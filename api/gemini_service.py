import asyncio
import inspect
import json
import os
import re
from pathlib import Path
from typing import Any

from gemini_webapi import GeminiClient

from api.cookie_store import get_active_cookies, parse_cookie_header, save_cookies

try:
    from gemini_webapi.exceptions import AuthError, GeminiError, UsageLimitExceeded
except Exception:  # pragma: no cover
    AuthError = Exception
    GeminiError = Exception
    UsageLimitExceeded = Exception

_CITE_START_RE = re.compile(r"\[cite_start\]\s*")
_CITE_TAG_RE = re.compile(r"\s*\[cite:\s*[\d,\s]+\]", re.IGNORECASE)
_ARTIFACT_RE = re.compile(r"https?://googleusercontent\.com/(?:\w+/)+\d+\n*")
_FENCE_SUFFIX_RE = re.compile(r"(```[a-zA-Z0-9_+-]*)\?[a-zA-Z0-9_=-]+")
_CODE_FENCE_RE = re.compile(r"^```(?:[a-zA-Z0-9_+-]+)?\s*\n([\s\S]*?)\n?```$", re.IGNORECASE)


class GenerationServiceError(Exception):
    def __init__(self, message: str, status_code: int = 500, code: str = "GENERATION_ERROR"):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


def clean_response_text(raw: str) -> str:
    if not raw:
        return ""
    text = _ARTIFACT_RE.sub("", raw)
    text = _CITE_START_RE.sub("", text)
    text = _CITE_TAG_RE.sub("", text)
    text = _FENCE_SUFFIX_RE.sub(r"\1", text)
    return text.strip()


def extract_valid_json(text: str) -> str | None:
    trimmed = text.strip()
    if not trimmed:
        return None
    candidates = [trimmed]
    fence_match = _CODE_FENCE_RE.match(trimmed)
    unfenced = fence_match.group(1).strip() if fence_match else trimmed
    if unfenced != trimmed:
        candidates.append(unfenced)

    for opener, closer in [("{", "}"), ("[", "]")]:
        start = unfenced.find(opener)
        end = unfenced.rfind(closer)
        if start != -1 and end > start:
            candidates.append(unfenced[start : end + 1])

    for candidate in candidates:
        try:
            json.loads(candidate)
            return candidate
        except Exception:
            continue
    return None


def _classify_category(name: str) -> str:
    lower = name.lower()
    if "auto" in lower:
        return "auto"
    if "thinking" in lower:
        return "thinking"
    if "flash" in lower:
        return "flash"
    if "pro" in lower or "advanced" in lower:
        return "pro"
    return "other"


ALL_PROTOCOLS = ["multipart", "openai", "claude", "gemini"]


def _build_public_models_from_client(client: GeminiClient | None) -> list[dict[str, Any]]:
    seen: set[str] = {"gemini-auto"}
    result: list[dict[str, Any]] = [
        {
            "id": "gemini-auto",
            "displayName": "Gemini Auto (Account Default)",
            "category": "auto",
            "supportsThinking": True,
            "supportsVision": True,
            "protocols": ALL_PROTOCOLS,
            "isAvailable": True,
            "isAlias": True,
            "description": "Routes to your Google account default model tier automatically.",
        }
    ]

    registry = getattr(client, "_model_registry", None) if client is not None else None
    if isinstance(registry, dict):
        for model_obj in registry.values():
            if not getattr(model_obj, "is_available", True):
                continue
            model_name = str(getattr(model_obj, "model_name", "") or "").strip()
            display_name = str(getattr(model_obj, "display_name", "") or model_name).strip()
            description = str(getattr(model_obj, "description", "") or "").strip()
            if not model_name or model_name.lower() in seen:
                continue
            seen.add(model_name.lower())
            result.append(
                {
                    "id": model_name,
                    "displayName": display_name,
                    "category": _classify_category(f"{model_name} {display_name}"),
                    "supportsThinking": True,
                    "supportsVision": True,
                    "protocols": ALL_PROTOCOLS,
                    "isAvailable": True,
                    "isAlias": False,
                    "description": description or f"Discovered live from Google account ({model_name}).",
                }
            )

    for alias_id, display, category, desc in [
        (
            "gemini-pro",
            "Gemini Pro (Best Available Pro)",
            "pro",
            "Selects the highest available Pro/Advanced tier on your account.",
        ),
        (
            "gemini-flash",
            "Gemini Flash (Fast)",
            "flash",
            "Selects the fastest available Flash tier on your account.",
        ),
        (
            "gemini-thinking",
            "Gemini Thinking (Extended Reasoning)",
            "thinking",
            "Enables extended reasoning mode on the best compatible model.",
        ),
    ]:
        if alias_id not in seen:
            seen.add(alias_id)
            result.append(
                {
                    "id": alias_id,
                    "displayName": display,
                    "category": category,
                    "supportsThinking": True,
                    "supportsVision": True,
                    "protocols": ALL_PROTOCOLS,
                    "isAvailable": True,
                    "isAlias": True,
                    "description": desc,
                }
            )

    return result


def _resolve_model_for_client(
    client: GeminiClient,
    requested_model: str,
    extended_thinking: bool,
) -> tuple[Any, str, bool]:
    req = (requested_model or "gemini-auto").strip().lower()
    thinking = extended_thinking or ("thinking" in req)
    registry = getattr(client, "_model_registry", None)
    available: list[Any] = (
        [m for m in registry.values() if getattr(m, "is_available", True)]
        if isinstance(registry, dict)
        else []
    )

    if req in {"", "auto", "default", "gemini-auto"}:
        if available:
            first = available[0]
            return first, str(getattr(first, "model_name", "gemini-auto")), thinking
        return None, "gemini-auto", thinking

    if req in {"thinking", "gemini-thinking"}:
        thinking = True
        for m in available:
            hay = f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
            if "thinking" in hay:
                return m, str(getattr(m, "model_name", "gemini-thinking")), True
        for m in available:
            hay = f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
            if "pro" in hay:
                return m, str(getattr(m, "model_name", "gemini-pro")), True
        if available:
            return available[0], str(getattr(available[0], "model_name", "gemini-thinking")), True
        return None, "gemini-thinking", True

    if req in {"pro", "gemini-pro", "gemini-advanced"}:
        pro_list = [
            m
            for m in available
            if (
                "pro" in f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
                or "advanced" in f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
            )
            and "flash" not in f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
        ]
        if pro_list:
            pro_list.sort(key=lambda x: str(getattr(x, "display_name", "")), reverse=True)
            return pro_list[0], str(getattr(pro_list[0], "model_name", "gemini-pro")), thinking
        if available:
            return available[0], str(getattr(available[0], "model_name", "gemini-auto")), thinking
        return "gemini-pro", "gemini-pro", thinking

    if req in {"flash", "gemini-flash"}:
        flash_list = [
            m
            for m in available
            if "flash" in f"{getattr(m, 'model_name', '')} {getattr(m, 'display_name', '')}".lower()
        ]
        if flash_list:
            flash_list.sort(key=lambda x: str(getattr(x, "display_name", "")), reverse=True)
            return flash_list[0], str(getattr(flash_list[0], "model_name", "gemini-flash")), thinking
        return "gemini-flash", "gemini-flash", thinking

    clean_req = req.removesuffix("-thinking")
    for m in available:
        name = str(getattr(m, "model_name", "")).lower()
        aliases = [str(a).lower() for a in getattr(m, "aliases", [])]
        if name == req or name == clean_req or req in aliases or clean_req in aliases:
            return m, str(getattr(m, "model_name", req)), thinking

    return req, req, thinking


def _should_auto_refresh() -> bool:
    if os.getenv("VERCEL"):
        return False
    return os.getenv("GEMINI_AUTO_REFRESH", "true").strip().lower() in {"1", "true", "yes"}


def _max_retries() -> int:
    try:
        return max(1, min(int(os.getenv("GEMINI_MAX_RETRIES", "3")), 5))
    except ValueError:
        return 3


def _build_client() -> GeminiClient:
    active = get_active_cookies()
    if active is None:
        raise GenerationServiceError(
            "Google session cookies are not configured. Sign in to Cookie Admin and paste your Cookie header or 1PSID/1PSIDTS pair.",
            status_code=503,
            code="COOKIES_MISSING",
        )

    psid = active["secure_1psid"]
    psidts = active["secure_1psidts"]

    init_sig = inspect.signature(GeminiClient.__init__)
    kwargs: dict[str, Any] = {}
    if "proxy" in init_sig.parameters and os.getenv("GEMINI_PROXY"):
        kwargs["proxy"] = os.getenv("GEMINI_PROXY")

    cookie_dir = os.getenv("GEMINI_COOKIE_PATH", "/tmp/gemini_cookies").strip()
    if cookie_dir:
        Path(cookie_dir).mkdir(parents=True, exist_ok=True)
        if "cookie_path" in init_sig.parameters:
            kwargs["cookie_path"] = cookie_dir

    client = GeminiClient(psid, psidts, **kwargs)

    # Inject auxiliary cookies from full browser Cookie header if provided
    if active.get("mode") == "header" and active.get("cookie_header"):
        extra = parse_cookie_header(active["cookie_header"])
        client_cookies = getattr(client, "cookies", None)
        if isinstance(client_cookies, dict):
            for k, v in extra.items():
                if k not in client_cookies and v:
                    client_cookies[k] = v

    return client


_client_lock = asyncio.Lock()
_persistent_client: GeminiClient | None = None


async def reset_persistent_client() -> None:
    global _persistent_client
    async with _client_lock:
        if _persistent_client is not None:
            close_fn = getattr(_persistent_client, "close", None)
            if callable(close_fn):
                try:
                    await close_fn()
                except Exception:
                    pass
            _persistent_client = None


async def _get_initialized_client() -> GeminiClient:
    global _persistent_client
    auto_refresh = _should_auto_refresh()

    if not auto_refresh:
        client = _build_client()
        await client.init(timeout=30, auto_close=False, close_delay=0, auto_refresh=False)
        return client

    async with _client_lock:
        if _persistent_client is None:
            client = _build_client()
            await client.init(timeout=30, auto_close=False, close_delay=300, auto_refresh=True)
            _persistent_client = client
        return _persistent_client


def _persist_rotated_cookies(
    active: dict[str, Any] | None,
    client: GeminiClient | None,
    force_timestamp_update: bool = False,
) -> bool:
    if active is None or active.get("source") != "admin_store" or client is None:
        return False

    raw_cookies = getattr(client, "cookies", None)
    if not isinstance(raw_cookies, dict):
        if force_timestamp_update:
            save_cookies(
                secure_1psid=active.get("secure_1psid", ""),
                secure_1psidts=active.get("secure_1psidts", ""),
                cookie_header=active.get("cookie_header", ""),
                mode=active.get("mode"),
                auth_user=active.get("auth_user", ""),
                updated_at=active.get("updated_at"),
            )
        return False

    next_psid = str(raw_cookies.get("__Secure-1PSID") or active.get("secure_1psid") or "").strip()
    next_psidts = str(
        raw_cookies.get("__Secure-1PSIDTS") or active.get("secure_1psidts") or ""
    ).strip()

    prev_header = str(active.get("cookie_header") or "").strip()
    merged_header = prev_header
    header_changed = False
    if active.get("mode") == "header":
        parsed_prev = parse_cookie_header(prev_header)
        merged_map = dict(parsed_prev)
        for k, v in raw_cookies.items():
            if k and v and str(merged_map.get(k, "")) != str(v):
                merged_map[str(k)] = str(v)
                header_changed = True
        merged_header = "; ".join(f"{k}={v}" for k, v in merged_map.items())

    pair_changed = (
        next_psid != str(active.get("secure_1psid") or "")
        or next_psidts != str(active.get("secure_1psidts") or "")
    )
    rotated = pair_changed or header_changed

    if rotated or force_timestamp_update:
        save_cookies(
            secure_1psid=next_psid,
            secure_1psidts=next_psidts,
            cookie_header=merged_header if active.get("mode") == "header" else "",
            mode=active.get("mode"),
            auth_user=active.get("auth_user", ""),
            updated_at=active.get("updated_at"),
        )
    return rotated


async def refresh_cookies_session() -> dict[str, Any]:
    active = get_active_cookies()
    if active is None:
        raise GenerationServiceError(
            "No Google session cookies configured to refresh.",
            status_code=400,
            code="COOKIES_MISSING",
        )

    await reset_persistent_client()
    auto_refresh = _should_auto_refresh()
    client: GeminiClient | None = None
    try:
        client = await _get_initialized_client()
        rotated = _persist_rotated_cookies(active, client, force_timestamp_update=True)
        return {"rotated": rotated}
    except AuthError as exc:
        await reset_persistent_client()
        raise GenerationServiceError(
            "Google session cookies expired or invalid. Please paste fresh cookies in Cookie Admin.",
            status_code=401,
            code="AUTH_ERROR",
        ) from exc
    except Exception as exc:
        await reset_persistent_client()
        raise GenerationServiceError(
            f"Session refresh failed: {exc}",
            status_code=502,
            code="SESSION_REFRESH_FAILED",
        ) from exc
    finally:
        if not auto_refresh and client is not None:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                try:
                    await close_fn()
                except Exception:
                    pass


async def discover_models() -> tuple[list[dict[str, Any]], bool]:
    active = get_active_cookies()
    if active is None:
        return _build_public_models_from_client(None), False

    auto_refresh = _should_auto_refresh()
    client: GeminiClient | None = None
    try:
        client = await _get_initialized_client()
        _persist_rotated_cookies(active, client, force_timestamp_update=False)
        return _build_public_models_from_client(client), True
    except AuthError as exc:
        await reset_persistent_client()
        raise GenerationServiceError(
            "Google session cookies expired or invalid. Update them in Cookie Admin.",
            status_code=401,
            code="AUTH_ERROR",
        ) from exc
    except Exception as exc:
        await reset_persistent_client()
        raise GenerationServiceError(
            f"Failed to validate Gemini session: {exc}",
            status_code=502,
            code="SESSION_CHECK_FAILED",
        ) from exc
    finally:
        if not auto_refresh and client is not None:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                try:
                    await close_fn()
                except Exception:
                    pass


async def _execute_single_turn(
    prompt: str,
    file_paths: list[Path],
    requested_model: str,
    extended_thinking: bool,
) -> tuple[str, str]:
    auto_refresh = _should_auto_refresh()
    client: GeminiClient | None = None
    response: Any = None
    model_label = requested_model or "gemini-auto"

    try:
        try:
            client = await _get_initialized_client()
        except GenerationServiceError:
            raise
        except AuthError as exc:
            await reset_persistent_client()
            raise GenerationServiceError(
                "Google session cookies expired or invalid (AuthError). Update them in Cookie Admin.",
                status_code=401,
                code="AUTH_ERROR",
            ) from exc
        except Exception as exc:
            await reset_persistent_client()
            raise GenerationServiceError(
                f"Failed to initialize Gemini session: {exc}",
                status_code=503,
                code="CLIENT_INIT_FAILED",
            ) from exc

        model_obj, model_label, thinking_flag = _resolve_model_for_client(
            client, requested_model, extended_thinking
        )
        gen_sig = inspect.signature(client.generate_content)
        gen_kwargs: dict[str, Any] = {}
        if model_obj is not None:
            gen_kwargs["model"] = model_obj
        if file_paths:
            gen_kwargs["files"] = [str(p) for p in file_paths]
        if "temporary" in gen_sig.parameters:
            gen_kwargs["temporary"] = True
        if "extended_thinking" in gen_sig.parameters and thinking_flag:
            gen_kwargs["extended_thinking"] = True

        try:
            response = await asyncio.wait_for(
                client.generate_content(prompt, **gen_kwargs),
                timeout=90,
            )
        except asyncio.TimeoutError as exc:
            raise GenerationServiceError(
                "Gemini request timed out after 90 seconds.",
                status_code=504,
                code="TIMEOUT",
            ) from exc
        except AuthError as exc:
            await reset_persistent_client()
            raise GenerationServiceError(
                "Google session cookies expired during generation (AuthError). Update them in Cookie Admin.",
                status_code=401,
                code="AUTH_ERROR",
            ) from exc
        except UsageLimitExceeded as exc:
            raise GenerationServiceError(
                f"Model ({model_label}) is rate-limited on this account.",
                status_code=429,
                code="RATE_LIMITED",
            ) from exc
        except GeminiError as exc:
            msg = str(exc)
            lower = msg.lower()
            if "429" in lower or "rate" in lower or "limit" in lower:
                raise GenerationServiceError(
                    f"Model ({model_label}) is rate-limited (429).",
                    status_code=429,
                    code="RATE_LIMITED",
                ) from exc
            if "1013" in lower:
                raise GenerationServiceError(
                    f"Transient Gemini upstream error (1013): {msg}",
                    status_code=502,
                    code="RETRYABLE_1013",
                ) from exc
            raise GenerationServiceError(
                f"Gemini generation error: {msg}",
                status_code=502,
                code="GEMINI_ERROR",
            ) from exc

        cleaned = clean_response_text(getattr(response, "text", None) or "")
        if not cleaned:
            raise GenerationServiceError(
                "Model returned an empty response.",
                status_code=502,
                code="EMPTY_RESPONSE",
            )
        _persist_rotated_cookies(get_active_cookies(), client, force_timestamp_update=False)
        return cleaned, model_label
    finally:
        cid = getattr(response, "cid", None) if response is not None else None
        if client is not None and cid:
            delete_fn = getattr(client, "delete_chat", None)
            if callable(delete_fn):
                try:
                    await delete_fn(cid)
                except Exception:
                    pass

        if not auto_refresh and client is not None:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                try:
                    await close_fn()
                except Exception:
                    pass


async def run_stateless_generate(
    prompt: str,
    file_paths: list[Path],
    requested_model: str = "gemini-auto",
    extended_thinking: bool = False,
    json_mode: bool = False,
    json_schema: Any = None,
) -> tuple[str, str]:
    effective_prompt = prompt
    if json_mode:
        schema_note = (
            f"Match this JSON Schema strictly:\n{json.dumps(json_schema)}"
            if json_schema
            else "Return a single valid JSON object or array."
        )
        effective_prompt = (
            "Respond with valid JSON ONLY. Do not use markdown code fences and do not include any text outside the JSON.\n"
            f"{schema_note}\n\n{prompt}"
        )

    retries = _max_retries()
    last_exc: GenerationServiceError | None = None
    text = ""
    model_label = requested_model

    for attempt in range(1, retries + 1):
        try:
            text, model_label = await _execute_single_turn(
                prompt=effective_prompt,
                file_paths=file_paths,
                requested_model=requested_model,
                extended_thinking=extended_thinking,
            )
            break
        except GenerationServiceError as exc:
            last_exc = exc
            retryable = exc.code in {"RETRYABLE_1013", "EMPTY_RESPONSE"} or exc.status_code >= 500
            if not retryable or attempt >= retries:
                raise
            await asyncio.sleep(0.4 * attempt)

    if not text and last_exc is not None:
        raise last_exc

    if json_mode:
        valid = extract_valid_json(text)
        if valid:
            return valid, model_label

        repair_prompt = (
            f"{effective_prompt}\n\n"
            "Your previous reply was not valid JSON. Reply again with strict JSON ONLY (no markdown fences, no commentary)."
        )
        try:
            repaired_text, repaired_model = await _execute_single_turn(
                prompt=repair_prompt,
                file_paths=file_paths,
                requested_model=requested_model,
                extended_thinking=extended_thinking,
            )
            valid_repaired = extract_valid_json(repaired_text)
            if valid_repaired:
                return valid_repaired, repaired_model
        except Exception:
            pass

    return text, model_label
