import asyncio
import inspect
import os
from pathlib import Path
from typing import Any

from gemini_webapi import GeminiClient

from api.cookie_store import get_active_cookies

try:
    from gemini_webapi.constants import Model as GeminiModel
except Exception:  # pragma: no cover
    GeminiModel = None

try:
    from gemini_webapi.exceptions import AuthError, GeminiError, UsageLimitExceeded
except Exception:  # pragma: no cover
    AuthError = Exception
    GeminiError = Exception
    UsageLimitExceeded = Exception


class GenerationServiceError(Exception):
    def __init__(self, message: str, status_code: int = 500, code: str = "GENERATION_ERROR"):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


def _discover_pro_model() -> Any:
    """Dynamically resolve the highest available Pro model. Never silently downgrade to Flash."""
    if GeminiModel is not None:
        pro_candidates = []
        for member in GeminiModel:
            name_upper = member.name.upper()
            val_str = str(getattr(member, "model_name", member.value)).lower()
            if ("PRO" in name_upper or "pro" in val_str) and "FLASH" not in name_upper and "flash" not in val_str:
                pro_candidates.append((name_upper, member))
        if pro_candidates:
            pro_candidates.sort(key=lambda item: item[0], reverse=True)
            return pro_candidates[0][1]
    return "gemini-2.5-pro"


def _resolve_requested_model(requested_model: str) -> tuple[Any, str]:
    normalized = (requested_model or "pro").strip().lower()
    if normalized in {"pro", "default", ""}:
        resolved = _discover_pro_model()
        label = getattr(resolved, "model_name", None) or getattr(resolved, "value", None) or str(resolved)
        if isinstance(label, tuple):
            label = str(label[0])
        return resolved, str(label)
    return normalized, normalized


def _should_auto_refresh() -> bool:
    if os.getenv("VERCEL"):
        return False
    return os.getenv("GEMINI_AUTO_REFRESH", "true").strip().lower() in {"1", "true", "yes"}


def _build_client() -> GeminiClient:
    cookies = get_active_cookies()
    if cookies is None:
        raise GenerationServiceError(
            "Google session cookies are not configured. Sign in to the Cookie Admin UI and save __Secure-1PSID and __Secure-1PSIDTS.",
            status_code=503,
            code="COOKIES_MISSING",
        )
    psid, psidts, _source = cookies

    init_sig = inspect.signature(GeminiClient.__init__)
    kwargs: dict[str, Any] = {}
    if "proxy" in init_sig.parameters and os.getenv("GEMINI_PROXY"):
        kwargs["proxy"] = os.getenv("GEMINI_PROXY")

    cookie_dir = os.getenv("GEMINI_COOKIE_PATH", "/tmp/gemini_cookies").strip()
    if cookie_dir:
        Path(cookie_dir).mkdir(parents=True, exist_ok=True)
        if "cookie_path" in init_sig.parameters:
            kwargs["cookie_path"] = cookie_dir

    return GeminiClient(psid, psidts, **kwargs)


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


async def run_stateless_generate(
    prompt: str,
    file_paths: list[Path],
    requested_model: str = "pro",
) -> tuple[str, str]:
    """
    Execute a single, stateless generate_content() call with optional image files.
    Passes temporary=True when supported and deletes response.cid in finally:.
    """
    auto_refresh = _should_auto_refresh()
    client: GeminiClient | None = None
    response: Any = None
    model_obj, model_label = _resolve_requested_model(requested_model)

    try:
        try:
            client = await _get_initialized_client()
        except GenerationServiceError:
            raise
        except AuthError as exc:
            await reset_persistent_client()
            raise GenerationServiceError(
                "Google session cookies expired or invalid (AuthError). Update __Secure-1PSID and __Secure-1PSIDTS in Cookie Admin.",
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

        gen_sig = inspect.signature(client.generate_content)
        gen_kwargs: dict[str, Any] = {"model": model_obj}
        if file_paths:
            gen_kwargs["files"] = [str(p) for p in file_paths]
        if "temporary" in gen_sig.parameters:
            gen_kwargs["temporary"] = True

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
                f"Active Pro model ({model_label}) is rate-limited on this account.",
                status_code=429,
                code="RATE_LIMITED",
            ) from exc
        except GeminiError as exc:
            msg = str(exc)
            lower = msg.lower()
            if "429" in lower or "rate" in lower or "limit" in lower:
                raise GenerationServiceError(
                    f"Pro model ({model_label}) is rate-limited (429).",
                    status_code=429,
                    code="RATE_LIMITED",
                ) from exc
            if "model" in lower or "unavailable" in lower:
                raise GenerationServiceError(
                    f"Requested model ({model_label}) is unavailable: {msg}",
                    status_code=503,
                    code="MODEL_UNAVAILABLE",
                ) from exc
            raise GenerationServiceError(
                f"Gemini generation error: {msg}",
                status_code=502,
                code="GEMINI_ERROR",
            ) from exc

        text = getattr(response, "text", None) or ""
        if not text.strip():
            raise GenerationServiceError(
                "Model returned an empty response.",
                status_code=502,
                code="EMPTY_RESPONSE",
            )
        return text, model_label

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
