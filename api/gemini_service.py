import asyncio
import http.client
import json
import os
import random
import re
import ssl
import sys
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple, Union

_API_DIR = str(Path(__file__).resolve().parent)
_ROOT_DIR = str(Path(__file__).resolve().parent.parent)
if _ROOT_DIR not in sys.path:
    sys.path.insert(0, _ROOT_DIR)
if _API_DIR not in sys.path:
    sys.path.insert(0, _API_DIR)

try:
    from api.cookie_store import (
        format_cookie_header,
        get_active_cookies,
        parse_cookie_header,
        sanitize_auth_user,
        save_cookies,
    )
except ImportError:
    from cookie_store import (  # type: ignore[no-redef]
        format_cookie_header,
        get_active_cookies,
        parse_cookie_header,
        sanitize_auth_user,
        save_cookies,
    )

DEFAULT_LANGUAGE = "en"
DEFAULT_PUSH_ID = "feeds/mcudyrk2a4khkz"
DEFAULT_METADATA = ["", "", "", None, None, None, None, None, None, ""]
MODEL_HEADER_KEY = "x-goog-ext-525001261-jspb"
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
)

_CITE_START_RE = re.compile(r"\[cite_start\]\s*")
_CITE_TAG_RE = re.compile(r"\s*\[cite:\s*[\d,\s]+\]", re.IGNORECASE)
_ARTIFACT_RE = re.compile(r"https?://googleusercontent\.com/(?:\w+/)+\d+\n*")
_FENCE_SUFFIX_RE = re.compile(r"(```[a-zA-Z0-9_+-]*)\?[a-zA-Z0-9_=-]+")
_CODE_FENCE_RE = re.compile(r"^```(?:[a-zA-Z0-9_+-]+)?\s*\n([\s\S]*?)\n?```$", re.IGNORECASE)

ALL_PROTOCOLS = ["multipart", "openai", "claude", "gemini"]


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


def extract_valid_json(text: str) -> Optional[str]:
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


def _build_public_models_from_client(
    discovered: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    seen: Set[str] = {"gemini-auto"}
    result: List[Dict[str, Any]] = [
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

    if isinstance(discovered, list):
        for m in discovered:
            if not isinstance(m, dict) or not m.get("isAvailable", True):
                continue
            model_name = str(m.get("modelName") or "").strip()
            display_name = str(m.get("displayName") or model_name).strip()
            description = str(m.get("description") or "").strip()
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
                    "description": description
                    or f"Discovered live from Google account ({m.get('modelId', model_name)}).",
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


def _merge_set_cookie_headers(jar: Dict[str, str], headers: List[Tuple[str, str]]) -> None:
    for hdr_name, hdr_val in headers:
        if hdr_name.lower() != "set-cookie" or not hdr_val:
            continue
        first_part = hdr_val.split(";", 1)[0].strip()
        if "=" not in first_part:
            continue
        k, v = first_part.split("=", 1)
        k = k.strip()
        v = v.strip()
        if k and v and v != "EXPIRED":
            jar[k] = v


def _https_request_sync(
    url: str,
    method: str,
    jar: Dict[str, str],
    headers: Optional[Dict[str, str]] = None,
    body: Optional[Union[bytes, str]] = None,
    timeout: int = 30,
    max_redirects: int = 6,
) -> Tuple[int, List[Tuple[str, str]], str, str]:
    current_url = url
    body_bytes: Optional[bytes] = None
    if isinstance(body, str):
        body_bytes = body.encode("utf-8")
    elif isinstance(body, bytes):
        body_bytes = body

    ssl_ctx = ssl.create_default_context()

    for _ in range(max_redirects + 1):
        parsed = urllib.parse.urlsplit(current_url)
        host = parsed.hostname or "gemini.google.com"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        req_headers: Dict[str, str] = {
            "User-Agent": USER_AGENT,
            "Accept": "*/*",
            "Accept-Language": "en-US,en;q=0.9",
        }
        if headers:
            req_headers.update(headers)

        cookie_str = format_cookie_header(jar)
        if cookie_str:
            req_headers["Cookie"] = cookie_str

        if body_bytes is not None and "Content-Length" not in req_headers:
            req_headers["Content-Length"] = str(len(body_bytes))

        conn: http.client.HTTPConnection
        if parsed.scheme == "http":
            conn = http.client.HTTPConnection(host, port, timeout=timeout)
        else:
            conn = http.client.HTTPSConnection(host, port, timeout=timeout, context=ssl_ctx)

        try:
            conn.request(method, path, body=body_bytes, headers=req_headers)
            resp = conn.getresponse()
            status_code = resp.status
            resp_headers = resp.getheaders()
            raw_data = resp.read()
        finally:
            conn.close()

        _merge_set_cookie_headers(jar, resp_headers)

        location = next(
            (val for name, val in resp_headers if name.lower() == "location" and val),
            None,
        )
        if location and status_code in (301, 302, 303, 307, 308):
            current_url = urllib.parse.urljoin(current_url, location)
            if status_code in (301, 302, 303):
                method = "GET"
                body_bytes = None
            continue

        return status_code, resp_headers, raw_data.decode("utf-8", errors="replace"), current_url

    return 508, [], "", current_url


def _extract_regex(text: str, pattern: str) -> Optional[str]:
    m = re.search(pattern, text)
    return m.group(1) if m and m.group(1) else None


def _build_jar_from_active(active: Dict[str, Any]) -> Dict[str, str]:
    jar: Dict[str, str] = {}
    if active.get("cookie_header"):
        jar.update(parse_cookie_header(str(active["cookie_header"])))
    if active.get("secure_1psid"):
        jar["__Secure-1PSID"] = str(active["secure_1psid"]).strip()
    if active.get("secure_1psidts"):
        jar["__Secure-1PSIDTS"] = str(active["secure_1psidts"]).strip()
    if "CONSENT" not in jar:
        jar["CONSENT"] = "YES+"
    return jar


def _extract_snlm0e(html: str) -> Optional[str]:
    return (
        _extract_regex(html, r'"SNlM0e"\s*:\s*"([^"]+)"')
        or _extract_regex(html, r"'SNlM0e'\s*:\s*'([^']+)'")
    )


def _init_session_sync(active: Dict[str, Any]) -> Dict[str, Any]:
    jar = _build_jar_from_active(active)
    if not jar.get("__Secure-1PSID"):
        raise GenerationServiceError(
            "Missing __Secure-1PSID in provided Google cookies.",
            status_code=400,
            code="COOKIES_INVALID",
        )

    auth_user = sanitize_auth_user(str(active.get("auth_user") or ""))
    nav_headers = {
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Sec-Fetch-Dest": "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "none",
        "Upgrade-Insecure-Requests": "1",
    }

    def fetch_app_page(slot: str) -> Tuple[int, str, str]:
        prefix = f"/u/{slot}" if slot else ""
        url = f"https://gemini.google.com{prefix}/app"
        status_code, _, body, final_url = _https_request_sync(
            url, "GET", jar, headers=nav_headers, timeout=25
        )
        return status_code, body, final_url

    status_code, body, final_url = fetch_app_page(auth_user)
    if status_code == 429:
        raise GenerationServiceError(
            "Google temporarily rate-limited requests from this server IP (HTTP 429).",
            status_code=429,
            code="RATE_LIMITED",
        )

    access_token = _extract_snlm0e(body)

    if not access_token:
        try:
            _https_request_sync(
                "https://accounts.google.com/RotateCookies",
                "POST",
                jar,
                headers={
                    "Content-Type": "application/json",
                    "Origin": "https://accounts.google.com",
                },
                body='[000,"-0000000000000000000"]',
                timeout=15,
            )
        except Exception:
            pass

        status_code, body, final_url = fetch_app_page(auth_user)
        access_token = _extract_snlm0e(body)

    if not access_token and not auth_user:
        for candidate_slot in ("0", "1", "2"):
            try:
                sc, b, furl = fetch_app_page(candidate_slot)
                tok = _extract_snlm0e(b)
                if tok:
                    access_token = tok
                    body = b
                    final_url = furl
                    auth_user = candidate_slot
                    break
            except Exception:
                continue

    if not access_token:
        raise GenerationServiceError(
            "Google session cookies are expired or invalid (SNlM0e token missing). Open a fresh Incognito/Private window, sign in to gemini.google.com, copy the full Cookie header from Network -> otAQ7b, and close the window without signing out.",
            status_code=401,
            code="AUTH_ERROR",
        )

    slot_match = re.search(r"/u/(\d+)/", final_url)
    if slot_match and not auth_user:
        auth_user = slot_match.group(1)

    return {
        "cookies": jar,
        "access_token": access_token,
        "build_label": _extract_regex(body, r'"cfb2h"\s*:\s*"([^"]+)"'),
        "session_id": _extract_regex(body, r'"FdrFJe"\s*:\s*"([^"]+)"'),
        "language": _extract_regex(body, r'"TuX5cc"\s*:\s*"([^"]+)"') or DEFAULT_LANGUAGE,
        "push_id": _extract_regex(body, r'"qKIAYe"\s*:\s*"([^"]+)"') or DEFAULT_PUSH_ID,
        "auth_user": auth_user,
        "client_session_id": str(uuid.uuid4()).upper(),
        "req_id": random.randint(10_000, 99_999),
    }


def _persist_rotated_cookies(
    active: Optional[Dict[str, Any]],
    jar: Optional[Dict[str, str]],
    detected_auth_user: str = "",
    force_timestamp_update: bool = False,
) -> bool:
    if active is None or active.get("source") != "admin_store" or jar is None:
        return False

    next_psid = str(jar.get("__Secure-1PSID") or active.get("secure_1psid") or "").strip()
    next_psidts = str(jar.get("__Secure-1PSIDTS") or active.get("secure_1psidts") or "").strip()
    next_auth_user = detected_auth_user or str(active.get("auth_user") or "")

    prev_header = str(active.get("cookie_header") or "").strip()
    merged_header = prev_header
    header_changed = False
    if active.get("mode") == "header":
        parsed_prev = parse_cookie_header(prev_header)
        merged_map = dict(parsed_prev)
        for k, v in jar.items():
            if k and v and str(merged_map.get(k, "")) != str(v):
                merged_map[str(k)] = str(v)
                header_changed = True
        merged_header = format_cookie_header(merged_map)

    pair_changed = (
        next_psid != str(active.get("secure_1psid") or "")
        or next_psidts != str(active.get("secure_1psidts") or "")
        or next_auth_user != str(active.get("auth_user") or "")
    )
    rotated = pair_changed or header_changed

    if rotated or force_timestamp_update:
        save_cookies(
            secure_1psid=next_psid,
            secure_1psidts=next_psidts,
            cookie_header=merged_header if active.get("mode") == "header" else "",
            mode=active.get("mode"),
            auth_user=next_auth_user,
            updated_at=active.get("updated_at"),
        )
    return rotated


def _parse_streaming_frames(raw_text: str) -> List[Any]:
    buf = raw_text
    if buf.startswith(")]}'"):
        buf = buf[4:].lstrip()

    frames: List[Any] = []
    pos = 0
    n = len(buf)

    while pos < n:
        while pos < n and buf[pos].isspace():
            pos += 1
        if pos >= n:
            break

        m = re.match(r"^(\d+)\n", buf[pos:])
        if not m:
            break

        unit_len = int(m.group(1))
        payload_start = pos + len(m.group(0))
        if unit_len <= 0 or payload_start + unit_len > n:
            break

        chunk = buf[payload_start : payload_start + unit_len].strip()
        pos = payload_start + unit_len
        if not chunk:
            continue

        try:
            parsed = json.loads(chunk)
            if isinstance(parsed, list):
                frames.extend(parsed)
            else:
                frames.append(parsed)
        except Exception:
            pass

    if frames:
        return frames

    trimmed = buf.strip()
    if not trimmed:
        return []
    try:
        whole = json.loads(trimmed)
        return whole if isinstance(whole, list) else [whole]
    except Exception:
        collected: List[Any] = []
        for line in trimmed.splitlines():
            l_str = line.strip()
            if not l_str:
                continue
            try:
                parsed = json.loads(l_str)
                if isinstance(parsed, list):
                    collected.extend(parsed)
                elif isinstance(parsed, dict):
                    collected.append(parsed)
            except Exception:
                pass
        return collected


def _compute_capacity(tier_flags: List[Any], cap_flags: List[Any]) -> Tuple[int, int]:
    if 21 in tier_flags:
        return 1, 13
    if 22 in tier_flags:
        return 2, 13
    if 115 in cap_flags:
        return 4, 12
    if 16 in tier_flags or 106 in cap_flags:
        return 3, 12
    if 8 in tier_flags or 19 in cap_flags:
        return 2, 12
    return 1, 12


def _parse_models_from_batch_exec(raw_text: str) -> Tuple[Optional[int], List[Dict[str, Any]]]:
    frames = _parse_streaming_frames(raw_text)
    for part in frames:
        if not isinstance(part, list) or len(part) < 3:
            continue
        if part[1] != "otAQ7b" or not isinstance(part[2], str):
            continue
        try:
            body = json.loads(part[2])
        except Exception:
            continue
        if not isinstance(body, list):
            continue

        status_code = body[14] if len(body) > 14 and isinstance(body[14], int) else None
        models_raw = body[15] if len(body) > 15 and isinstance(body[15], list) else []
        tier_flags = body[16] if len(body) > 16 and isinstance(body[16], list) else []
        cap_flags = body[17] if len(body) > 17 and isinstance(body[17], list) else []
        capacity, capacity_field = _compute_capacity(tier_flags, cap_flags)
        unauth = status_code == 1016

        models: List[Dict[str, Any]] = []
        for item in models_raw:
            if not isinstance(item, list) or not item or not isinstance(item[0], str) or not item[0]:
                continue
            model_id = item[0]
            cat_name = str(
                (item[1] if len(item) > 1 and item[1] else None)
                or (item[10] if len(item) > 10 and item[10] else "")
                or ""
            ).strip()
            disp_name = str(
                (item[11] if len(item) > 11 and item[11] else None)
                or (item[19] if len(item) > 19 and item[19] else None)
                or (item[1] if len(item) > 1 and item[1] else "")
                or ""
            ).strip()
            desc = str(
                (item[12] if len(item) > 12 and item[12] else None)
                or (item[2] if len(item) > 2 and item[2] else "")
                or ""
            ).strip()
            model_number = (
                item[17]
                if len(item) > 17 and isinstance(item[17], int)
                else (item[9] if len(item) > 9 and isinstance(item[9], int) else 1)
            )

            aliases: Set[str] = {model_id.lower()}
            ver_match = re.search(r"\b(\d+)(?:\.\d+)?\b", disp_name)
            major_ver = ver_match.group(1) if ver_match else None
            primary_name = f"gemini-{model_id}"

            if cat_name:
                slug = re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9.]+", "-", cat_name.lower()))
                aliases.update({cat_name.lower(), slug, f"gemini-{slug}"})
                if major_ver:
                    aliases.add(f"gemini-{major_ver}-${slug}")
                primary_name = f"gemini-{slug}"

            if disp_name:
                d_slug = re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9.]+", "-", disp_name.lower()))
                aliases.update({disp_name.lower(), d_slug, f"gemini-{d_slug}"})
                if not cat_name:
                    primary_name = f"gemini-{d_slug}"

            aliases.add(primary_name)
            models.append(
                {
                    "modelId": model_id,
                    "modelName": primary_name,
                    "displayName": disp_name or cat_name or model_id,
                    "description": desc,
                    "capacity": capacity,
                    "capacityField": capacity_field,
                    "modelNumber": model_number,
                    "isAvailable": not (unauth and len(models) > 0),
                    "aliases": list(aliases),
                }
            )
        return status_code, models
    return None, []


def _batch_execute_sync(ctx: Dict[str, Any], rpcid: str, payload_json_str: str) -> str:
    reqid = int(ctx["req_id"])
    ctx["req_id"] = reqid + 100_000
    auth_user = str(ctx.get("auth_user") or "")
    prefix = f"/u/{auth_user}" if auth_user else ""

    params: Dict[str, str] = {
        "rpcids": rpcid,
        "hl": str(ctx.get("language") or DEFAULT_LANGUAGE),
        "_reqid": str(reqid),
        "rt": "c",
        "source-path": f"{prefix}/app",
    }
    if ctx.get("build_label"):
        params["bl"] = str(ctx["build_label"])
    if ctx.get("session_id"):
        params["f.sid"] = str(ctx["session_id"])

    url = f"https://gemini.google.com{prefix}/_/BardChatUi/data/batchexecute?{urllib.parse.urlencode(params)}"
    batch_header = [
        1,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        [4, 5, 6, 8],
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        ctx["client_session_id"],
    ]
    form_body = urllib.parse.urlencode(
        {
            "at": str(ctx["access_token"]),
            "f.req": json.dumps([[[rpcid, payload_json_str, None, "generic"]]]),
        }
    )

    _, _, body, _ = _https_request_sync(
        url,
        "POST",
        ctx["cookies"],
        headers={
            "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Same-Domain": "1",
            MODEL_HEADER_KEY: json.dumps(batch_header),
            "x-goog-ext-73010989-jspb": "[0]",
        },
        body=form_body,
        timeout=25,
    )
    return body


async def reset_persistent_client() -> None:
    return None


async def refresh_cookies_session() -> Dict[str, Any]:
    active = get_active_cookies()
    if active is None:
        raise GenerationServiceError(
            "No Google session cookies configured to refresh.",
            status_code=400,
            code="COOKIES_MISSING",
        )

    def _run_refresh() -> Dict[str, Any]:
        jar = _build_jar_from_active(active)
        try:
            _https_request_sync(
                "https://accounts.google.com/RotateCookies",
                "POST",
                jar,
                headers={
                    "Content-Type": "application/json",
                    "Origin": "https://accounts.google.com",
                },
                body='[000,"-0000000000000000000"]',
                timeout=15,
            )
        except Exception:
            pass

        updated_active = dict(active)
        if active.get("mode") == "header":
            updated_active["cookie_header"] = format_cookie_header(jar)
        updated_active["secure_1psid"] = jar.get("__Secure-1PSID") or active.get("secure_1psid", "")
        updated_active["secure_1psidts"] = jar.get("__Secure-1PSIDTS") or active.get(
            "secure_1psidts", ""
        )

        ctx = _init_session_sync(updated_active)
        rotated = _persist_rotated_cookies(
            active,
            ctx["cookies"],
            detected_auth_user=str(ctx.get("auth_user") or ""),
            force_timestamp_update=True,
        )
        return {"rotated": rotated}

    return await asyncio.to_thread(_run_refresh)


async def discover_models() -> Tuple[List[Dict[str, Any]], bool]:
    active = get_active_cookies()
    if active is None:
        return _build_public_models_from_client(None), False

    def _run_discover() -> Tuple[List[Dict[str, Any]], bool]:
        ctx = _init_session_sync(active)
        raw_models: List[Dict[str, Any]] = []
        try:
            batch_body = _batch_execute_sync(ctx, "otAQ7b", "[]")
            account_status, raw_models = _parse_models_from_batch_exec(batch_body)
            if account_status == 1016 and not raw_models:
                raise GenerationServiceError(
                    "Google session cookies are unauthenticated or expired (1016). Please paste fresh cookies in Cookie Admin.",
                    status_code=401,
                    code="AUTH_ERROR",
                )
            if account_status == 1060:
                raise GenerationServiceError(
                    "Gemini web access is not supported in this server region (1060).",
                    status_code=403,
                    code="LOCATION_REJECTED",
                )
        except GenerationServiceError:
            raise
        except Exception:
            raw_models = []

        _persist_rotated_cookies(
            active,
            ctx["cookies"],
            detected_auth_user=str(ctx.get("auth_user") or ""),
            force_timestamp_update=False,
        )
        return _build_public_models_from_client(raw_models), True

    return await asyncio.to_thread(_run_discover)


def _select_target_model(
    models: List[Dict[str, Any]],
    requested_model: str,
    requested_thinking: bool,
) -> Tuple[Optional[Dict[str, Any]], str, bool]:
    req_raw = (requested_model or "gemini-auto").strip().lower()
    extended_thinking = requested_thinking or ("thinking" in req_raw)
    available = [m for m in models if m.get("isAvailable", True)]

    if req_raw in {"", "auto", "default", "gemini-auto"}:
        first = available[0] if available else None
        return first, str(first["modelName"]) if first else "gemini-auto", extended_thinking

    if req_raw in {"thinking", "gemini-thinking"}:
        extended_thinking = True
        for m in available:
            if "thinking" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower():
                return m, str(m["modelName"]), True
        for m in available:
            if "pro" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower():
                return m, str(m["modelName"]), True
        first = available[0] if available else None
        return first, str(first["modelName"]) if first else "gemini-thinking", True

    if req_raw in {"pro", "gemini-pro", "gemini-advanced"}:
        pro_models = [
            m
            for m in available
            if (
                "pro" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
                or "advanced" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
            )
            and "flash" not in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
        ]
        if pro_models:
            pro_models.sort(key=lambda x: str(x.get("displayName", "")), reverse=True)
            return pro_models[0], str(pro_models[0]["modelName"]), extended_thinking
        first = available[0] if available else None
        return first, str(first["modelName"]) if first else "gemini-pro", extended_thinking

    if req_raw in {"flash", "gemini-flash"}:
        flash_models = [
            m
            for m in available
            if "flash" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
        ]
        if flash_models:
            flash_models.sort(key=lambda x: str(x.get("displayName", "")), reverse=True)
            return flash_models[0], str(flash_models[0]["modelName"]), extended_thinking
        first = available[0] if available else None
        return first, str(first["modelName"]) if first else "gemini-flash", extended_thinking

    norm = req_raw[:-9] if req_raw.endswith("-thinking") else req_raw
    for m in available:
        m_name = str(m.get("modelName", "")).lower()
        aliases = [str(a).lower() for a in m.get("aliases", [])]
        if m_name in {req_raw, norm} or req_raw in aliases or norm in aliases:
            return m, str(m["modelName"]), extended_thinking

    for m in available:
        if norm in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower():
            return m, str(m["modelName"]), extended_thinking

    first = available[0] if available else None
    return first, req_raw, extended_thinking


def _build_model_header(
    model: Dict[str, Any],
    client_session_id: str,
    extended_thinking: bool,
) -> Dict[str, str]:
    cap = model.get("capacity", 1)
    cap_field = model.get("capacityField", 12)
    model_num = model.get("modelNumber", 1)
    model_id = model.get("modelId", "")
    tail = f"null,{cap}" if cap_field == 13 else f"{cap}"
    header_arr = json.loads(
        f"[1,null,null,null,{json.dumps(model_id)},null,null,0,[4,5,6,8],null,null,{tail},null,null,{model_num}]"
    )
    header_arr.extend([2 if extended_thinking else 1, client_session_id])
    return {
        MODEL_HEADER_KEY: json.dumps(header_arr),
        "x-goog-ext-73010989-jspb": "[0]",
        "x-goog-ext-73010990-jspb": "[0,0,0]",
    }


def _upload_image_sync(ctx: Dict[str, Any], file_path: Path) -> Tuple[str, str]:
    ext = file_path.suffix.lower()
    mime = (
        "image/png"
        if ext == ".png"
        else ("image/webp" if ext == ".webp" else "image/jpeg")
    )
    safe_name = re.sub(r'["\r\n]', "_", file_path.name) or "image.jpg"
    raw_bytes = file_path.read_bytes()
    boundary = f"----GeminiBoundary{uuid.uuid4().hex[:24]}"

    header_part = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{safe_name}"\r\n'
        f"Content-Type: {mime}\r\n\r\n"
    ).encode("utf-8")
    footer_part = f"\r\n--{boundary}--\r\n".encode("utf-8")
    body = header_part + raw_bytes + footer_part

    status_code, _, resp_body, _ = _https_request_sync(
        "https://content-push.googleapis.com/upload",
        "POST",
        ctx["cookies"],
        headers={
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Tenant-Id": "bard-storage",
            "Push-ID": str(ctx.get("push_id") or DEFAULT_PUSH_ID),
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        body=body,
        timeout=45,
    )
    if status_code < 200 or status_code >= 300 or not resp_body.strip():
        raise GenerationServiceError(
            f'Failed to upload image "{safe_name}" to Gemini ({status_code}).',
            status_code=502,
            code="UPLOAD_FAILED",
        )
    return resp_body.strip(), safe_name


def _execute_single_turn_sync(
    prompt: str,
    file_paths: List[Path],
    requested_model: str,
    extended_thinking: bool,
) -> Tuple[str, str]:
    active = get_active_cookies()
    if active is None:
        raise GenerationServiceError(
            "Google session cookies are not configured. Sign in to Cookie Admin and paste your Cookie header or 1PSID/1PSIDTS pair.",
            status_code=503,
            code="COOKIES_MISSING",
        )

    ctx = _init_session_sync(active)
    raw_models: List[Dict[str, Any]] = []
    try:
        batch_body = _batch_execute_sync(ctx, "otAQ7b", "[]")
        account_status, raw_models = _parse_models_from_batch_exec(batch_body)
        if account_status == 1016 and not raw_models:
            raise GenerationServiceError(
                "Google session cookies are unauthenticated or expired (1016). Please update them in Cookie Admin.",
                status_code=401,
                code="AUTH_ERROR",
            )
        if account_status == 1060:
            raise GenerationServiceError(
                "Gemini web access is not supported in this server location (1060).",
                status_code=403,
                code="LOCATION_REJECTED",
            )
    except GenerationServiceError:
        raise
    except Exception:
        raw_models = []

    selected, model_label, thinking_flag = _select_target_model(
        raw_models, requested_model, extended_thinking
    )

    req_file_data: Optional[List[Any]] = None
    if file_paths:
        uploaded = [_upload_image_sync(ctx, p) for p in file_paths]
        req_file_data = [[[url], fname] for url, fname in uploaded]

    cid: Optional[str] = None
    try:
        reqid = int(ctx["req_id"])
        ctx["req_id"] = reqid + 100_000
        auth_user = str(ctx.get("auth_user") or "")
        prefix = f"/u/{auth_user}" if auth_user else ""

        params: Dict[str, str] = {
            "hl": str(ctx.get("language") or DEFAULT_LANGUAGE),
            "_reqid": str(reqid),
            "rt": "c",
        }
        if ctx.get("build_label"):
            params["bl"] = str(ctx["build_label"])
        if ctx.get("session_id"):
            params["f.sid"] = str(ctx["session_id"])

        gen_url = (
            f"https://gemini.google.com{prefix}"
            f"/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate"
            f"?{urllib.parse.urlencode(params)}"
        )

        uuid_upper = str(uuid.uuid4()).upper()
        inner_req_list: List[Any] = [None] * 81
        inner_req_list[0] = [prompt, 0, None, req_file_data, None, None, 0]
        inner_req_list[1] = [str(ctx.get("language") or DEFAULT_LANGUAGE)]
        inner_req_list[2] = DEFAULT_METADATA
        inner_req_list[6] = [1]
        inner_req_list[7] = 1
        inner_req_list[10] = 1
        inner_req_list[11] = 0
        inner_req_list[17] = [[0]]
        inner_req_list[18] = 0
        inner_req_list[27] = 1
        inner_req_list[30] = [4]
        inner_req_list[41] = [1]
        inner_req_list[45] = 1
        inner_req_list[53] = 0
        inner_req_list[59] = uuid_upper
        inner_req_list[61] = []
        inner_req_list[68] = 1
        inner_req_list[79] = int(selected["modelNumber"]) if selected else 1
        inner_req_list[80] = 2 if thinking_flag else 1

        model_headers = (
            _build_model_header(selected, str(ctx["client_session_id"]), thinking_flag)
            if selected
            else {}
        )
        form_body = urllib.parse.urlencode(
            {
                "at": str(ctx["access_token"]),
                "f.req": json.dumps([None, json.dumps(inner_req_list)]),
            }
        )

        req_headers = {
            "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Same-Domain": "1",
            "x-goog-ext-525005358-jspb": f'["{uuid_upper}",1]',
            **model_headers,
        }

        status_code, _, gen_body, _ = _https_request_sync(
            gen_url,
            "POST",
            ctx["cookies"],
            headers=req_headers,
            body=form_body,
            timeout=90,
        )

        if status_code == 429:
            raise GenerationServiceError(
                f"Model {model_label} is temporarily rate-limited (429). Please retry shortly.",
                status_code=429,
                code="RATE_LIMITED",
            )
        if status_code != 200:
            raise GenerationServiceError(
                f"Gemini StreamGenerate returned HTTP {status_code}. Refresh cookies in Cookie Admin.",
                status_code=401 if status_code in (401, 403) else 502,
                code="GENERATE_HTTP_ERROR",
            )

        frames = _parse_streaming_frames(gen_body)
        final_text = ""

        for part in frames:
            if not isinstance(part, list):
                continue

            part5 = part[5] if len(part) > 5 else None
            err_code = None
            if (
                isinstance(part5, list)
                and len(part5) > 2
                and isinstance(part5[2], list)
                and part5[2]
                and isinstance(part5[2][0], list)
                and len(part5[2][0]) > 1
                and isinstance(part5[2][0][1], list)
                and part5[2][0][1]
            ):
                err_code = part5[2][0][1][0]

            if err_code == 1037:
                raise GenerationServiceError(
                    f"Usage limit exceeded for {model_label} on this Google account (1037). Try Gemini Flash or Gemini Auto.",
                    status_code=429,
                    code="RATE_LIMITED",
                )
            if err_code == 1060:
                raise GenerationServiceError(
                    "Requests from this server IP are temporarily blocked by Google (1060).",
                    status_code=429,
                    code="IP_BLOCKED",
                )
            if err_code in (1050, 1052):
                raise GenerationServiceError(
                    f"Model {model_label} is unavailable for this Google session ({err_code}).",
                    status_code=503,
                    code="MODEL_UNAVAILABLE",
                )
            if err_code == 1013:
                raise GenerationServiceError(
                    "Transient Gemini upstream error (1013).",
                    status_code=502,
                    code="RETRYABLE_1013",
                )
            if isinstance(err_code, int):
                raise GenerationServiceError(
                    f"Gemini returned error code {err_code}. Try refreshing your cookies in Cookie Admin.",
                    status_code=502,
                    code="GEMINI_WEB_ERROR",
                )

            inner_str = part[2] if len(part) > 2 else None
            if not isinstance(inner_str, str) or not inner_str:
                continue

            try:
                part_json = json.loads(inner_str)
            except Exception:
                continue
            if not isinstance(part_json, list):
                continue

            m_data = part_json[1] if len(part_json) > 1 else None
            if isinstance(m_data, list) and m_data and isinstance(m_data[0], str) and m_data[0]:
                cid = m_data[0]

            candidates = part_json[4] if len(part_json) > 4 else None
            if not isinstance(candidates, list) or not candidates:
                continue

            first_cand = candidates[0]
            if not isinstance(first_cand, list):
                continue

            cand_text = ""
            if (
                len(first_cand) > 1
                and isinstance(first_cand[1], list)
                and first_cand[1]
                and isinstance(first_cand[1][0], str)
            ):
                cand_text = first_cand[1][0]

            if (
                re.match(r"^https?://googleusercontent\.com/card_content/\d+", cand_text)
                and len(first_cand) > 22
                and isinstance(first_cand[22], list)
                and first_cand[22]
                and isinstance(first_cand[22][0], str)
            ):
                cand_text = first_cand[22][0]

            cleaned = clean_response_text(cand_text)
            if cleaned:
                final_text = cleaned

        if not final_text:
            raise GenerationServiceError(
                "Gemini returned an empty response. Your cookies may need refreshing in Cookie Admin.",
                status_code=502,
                code="EMPTY_RESPONSE",
            )

        _persist_rotated_cookies(
            active,
            ctx["cookies"],
            detected_auth_user=str(ctx.get("auth_user") or ""),
            force_timestamp_update=False,
        )
        return final_text, model_label
    finally:
        if cid:
            try:
                _batch_execute_sync(ctx, "GzXR5e", json.dumps([cid]))
            except Exception:
                pass


def _max_retries() -> int:
    try:
        return max(1, min(int(os.getenv("GEMINI_MAX_RETRIES", "3")), 5))
    except ValueError:
        return 3


async def run_stateless_generate(
    prompt: str,
    file_paths: List[Path],
    requested_model: str = "gemini-auto",
    extended_thinking: bool = False,
    json_mode: bool = False,
    json_schema: Any = None,
) -> Tuple[str, str]:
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
    last_exc: Optional[GenerationServiceError] = None
    text = ""
    model_label = requested_model

    for attempt in range(1, retries + 1):
        try:
            text, model_label = await asyncio.to_thread(
                _execute_single_turn_sync,
                effective_prompt,
                file_paths,
                requested_model,
                extended_thinking,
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
            repaired_text, repaired_model = await asyncio.to_thread(
                _execute_single_turn_sync,
                repair_prompt,
                file_paths,
                requested_model,
                extended_thinking,
            )
            valid_repaired = extract_valid_json(repaired_text)
            if valid_repaired:
                return valid_repaired, repaired_model
        except Exception:
            pass

    return text, model_label
