import asyncio
import concurrent.futures
import copy
import hashlib
import http.client
import json
import os
import random
import re
import select
import ssl
import sys
import threading
import time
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
        compute_fingerprint,
        format_cookie_header,
        get_active_cookies,
        parse_cookie_header,
        sanitize_auth_user,
        save_cookies,
    )
except ImportError:
    from cookie_store import (  # type: ignore[no-redef]
        compute_fingerprint,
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
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
)

_CITE_START_RE = re.compile(r"\[cite_start\]\s*")
_CITE_TAG_RE = re.compile(r"\s*\[cite:\s*[\d,\s]+\]", re.IGNORECASE)
_ARTIFACT_RE = re.compile(r"https?://googleusercontent\.com/(?:\w+/)+\d+\n*")
_FENCE_SUFFIX_RE = re.compile(r"(```[a-zA-Z0-9_+-]*)\?[a-zA-Z0-9_=-]+")
_CODE_FENCE_RE = re.compile(r"^```(?:[a-zA-Z0-9_+-]+)?\s*\n([\s\S]*?)\n?```$", re.IGNORECASE)

ALL_PROTOCOLS = ["multipart", "openai", "claude", "gemini"]
ALL_THINKING_MODES = ["off", "auto", "minimal", "low", "medium", "high"]

THINKING_MODES_CATALOG: List[Dict[str, Any]] = [
    {
        "id": "off",
        "label": "Off (Direct Fast)",
        "description": "Low/off reasoning effort (upstream wire level 1) for lowest latency.",
        "upstreamFlag": 1,
    },
    {
        "id": "auto",
        "label": "Auto (Model Native)",
        "description": "Uses each model's native Gemini Web reasoning mode (level 2 for Thinking/Pro, level 1 for Flash).",
        "upstreamFlag": 2,
    },
    {
        "id": "minimal",
        "label": "Minimal (Quick Check)",
        "description": "Uses fast reasoning effort (upstream wire level 1) with concise verification.",
        "upstreamFlag": 1,
    },
    {
        "id": "low",
        "label": "Low (Fast Thinking)",
        "description": "Maps to ntthanh2603 low effort (upstream wire level 1).",
        "upstreamFlag": 1,
    },
    {
        "id": "medium",
        "label": "Medium (Standard Thinking)",
        "description": "Maps to ntthanh2603 medium effort (upstream wire level 4).",
        "upstreamFlag": 4,
    },
    {
        "id": "high",
        "label": "High (Deep Think)",
        "description": "Maps to ntthanh2603 high effort (upstream wire level 2) with full thought summary extraction.",
        "upstreamFlag": 2,
    },
]

REAL_GEMINI_WEB_MODELS: List[Dict[str, Any]] = [
    {
        "modelId": "fbb127bbb056c959",
        "modelName": "gemini-3.6-flash",
        "displayName": "Gemini 3.6 Flash",
        "description": "Fallback Flash model profile (live otAQ7b account models take priority when cookies are connected).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": [
            "fbb127bbb056c959",
            "gemini-3.6-flash",
            "3.6-flash",
            "flash",
            "gemini-flash",
        ],
        "liveDiscovered": False,
    },
    {
        "modelId": "fbb127bbb056c959",
        "modelName": "gemini-auto",
        "displayName": "Gemini Auto",
        "description": "Adaptive Gemini Web router (fast direct mode by default; uses account Auto model when available via otAQ7b).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": ["gemini-auto", "auto", "default"],
        "liveDiscovered": False,
    },
    {
        "modelId": "cf41b0e0dd7d53e5",
        "modelName": "gemini-3.5-flash-lite",
        "displayName": "Gemini 3.5 Flash-Lite",
        "description": "Ultra-fast ~1s lightweight multimodal & captcha OCR model on Gemini Web (zexadev Nov 2026 upstream ID cf41b0e0dd7d53e5, mode #6).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 6,
        "isAvailable": True,
        "aliases": [
            "cf41b0e0dd7d53e5",
            "gemini-3.5-flash-lite",
            "3.5-flash-lite",
            "flash-lite",
            "gemini-flash-lite",
            "lite",
        ],
        "liveDiscovered": False,
    },
    {
        "modelId": "56fdd199312815e2",
        "modelName": "gemini-4-hydrogen",
        "displayName": "Gemini 4 Hydrogen (3.8 Flash)",
        "description": "High-speed signed-in multimodal & reasoning model on Gemini Web (zexadev Nov 2026 upstream ID 56fdd199312815e2, mode #1).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": [
            "56fdd199312815e2",
            "gemini-4-hydrogen",
            "4-hydrogen",
            "hydrogen",
            "gemini-3.8-flash",
            "3.8-flash",
            "gemini-3.7-flash",
            "3.7-flash",
            "thinking",
            "gemini-thinking",
        ],
        "liveDiscovered": False,
    },
    {
        "modelId": "e6fa609c3fa255c0",
        "modelName": "gemini-4-neon",
        "displayName": "Gemini 4 Neon (3.1 Pro)",
        "description": "Deeper multi-step analysis, coding, and reasoning model replacing 3.1 Pro (zexadev Nov 2026 upstream ID e6fa609c3fa255c0, mode #3).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 3,
        "isAvailable": True,
        "aliases": [
            "e6fa609c3fa255c0",
            "gemini-4-neon",
            "4-neon",
            "neon",
            "gemini-3.1-pro",
            "3.1-pro",
            "pro",
            "gemini-pro",
            "gemini-3.0-flash-thinking",
            "3.0-flash-thinking",
            "gemini-3-thinking",
        ],
        "liveDiscovered": False,
    },
    {
        "modelId": "95a4c0abcba24364",
        "modelName": "gemini-4-carbon",
        "displayName": "Gemini 4 Carbon (4 Argon)",
        "description": "Flagship complex reasoning, deep research, and architecture model (zexadev Nov 2026 upstream ID 95a4c0abcba24364, mode #8).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 8,
        "isAvailable": True,
        "aliases": [
            "95a4c0abcba24364",
            "gemini-4-carbon",
            "4-carbon",
            "carbon",
            "gemini-4-argon",
            "4-argon",
            "argon",
            "gemini-deep-research",
            "deep-research",
        ],
        "liveDiscovered": False,
    },
    {
        "modelId": "fbb127bbb056c959",
        "modelName": "gemini-2.5-flash",
        "displayName": "Gemini 2.5 Flash (→ 3.6 Flash)",
        "description": "Compatible alias routed to live Gemini 3.6 Flash (upstream ID fbb127bbb056c959, mode #1).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": ["gemini-2.5-flash", "2.5-flash"],
        "liveDiscovered": False,
    },
    {
        "modelId": "56fdd199312815e2",
        "modelName": "gemini-3.0-flash",
        "displayName": "Gemini 3.0 Flash (→ 4 Hydrogen)",
        "description": "Compatible alias routed to live Gemini 4 Hydrogen / 3.8 Flash (upstream ID 56fdd199312815e2, mode #1).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": ["gemini-3.0-flash", "3.0-flash", "gemini-3-flash"],
        "liveDiscovered": False,
    },
    {
        "modelId": "e6fa609c3fa255c0",
        "modelName": "gemini-2.5-pro",
        "displayName": "Gemini 2.5 Pro (→ 4 Neon)",
        "description": "Compatible alias routed to live Gemini 4 Neon / 3.1 Pro (upstream ID e6fa609c3fa255c0, mode #3).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 3,
        "isAvailable": True,
        "aliases": ["gemini-2.5-pro", "2.5-pro"],
        "liveDiscovered": False,
    },
    {
        "modelId": "95a4c0abcba24364",
        "modelName": "gemini-3.0-pro",
        "displayName": "Gemini 3.0 Pro (→ 4 Carbon)",
        "description": "Compatible alias routed to live Gemini 4 Carbon / 4 Argon (upstream ID 95a4c0abcba24364, mode #8).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 8,
        "isAvailable": True,
        "aliases": ["gemini-3.0-pro", "3.0-pro", "gemini-3-pro"],
        "liveDiscovered": False,
    },
    {
        # Live-discovered friendly IDs from the Gemini website's own
        # picker, pinned here with their real upstream hexes (verified
        # against live /api/models 2026-12-01 — note Everyday help is
        # Hydrogen's hex, not 3.6-flash's). Generation uses
        # fast_nonblocking discovery, which returns [] on a cold
        # models cache, so without these entries an unmatched ID
        # silently fell back to the first catalog entry. If Google
        # ever rotates these hexes, the pins need updating.
        "modelId": "56fdd199312815e2",
        "modelName": "gemini-everyday-help",
        "displayName": "Everyday help",
        "description": "Live Gemini Web picker entry (upstream ID 56fdd199312815e2, mode #1).",
        "capacity": 1,
        "capacityField": 12,
        "modelNumber": 1,
        "isAvailable": True,
        "aliases": ["gemini-everyday-help"],
        "liveDiscovered": False,
    },
    {
        "modelId": "e6fa609c3fa255c0",
        "modelName": "gemini-deeper-analysis-neon",
        "displayName": "Deeper analysis",
        "description": "Live Gemini Web picker entry (upstream ID e6fa609c3fa255c0, mode #3).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 3,
        "isAvailable": True,
        "aliases": ["gemini-deeper-analysis-neon"],
        "liveDiscovered": False,
    },
    {
        "modelId": "95a4c0abcba24364",
        "modelName": "gemini-code-and-complex-work-carbon",
        "displayName": "Code and complex work",
        "description": "Live Gemini Web picker entry (upstream ID 95a4c0abcba24364, mode #8).",
        "capacity": 2,
        "capacityField": 12,
        "modelNumber": 8,
        "isAvailable": True,
        "aliases": ["gemini-code-and-complex-work-carbon"],
        "liveDiscovered": False,
    },
]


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
    if "research" in lower or "carbon" in lower or "argon" in lower:
        return "research"
    if "thinking" in lower or "reasoning" in lower:
        return "thinking"
    if "flash" in lower or "hydrogen" in lower or "lite" in lower:
        return "flash"
    if "pro" in lower or "neon" in lower or "advanced" in lower or "ultra" in lower:
        return "pro"
    return "other"


def _default_thinking_mode_for_category(category: str) -> str:
    if category in {"thinking", "pro", "research"}:
        return "high"
    return "off"


def normalize_thinking_mode(
    raw_mode: Optional[Union[str, bool]] = None,
    fallback_boolean: Optional[bool] = None,
) -> str:
    if isinstance(raw_mode, bool):
        return "high" if raw_mode else "off"
    cleaned = str(raw_mode or "").strip().lower()
    if cleaned in {"off", "none", "false", "0", "disabled"}:
        return "off"
    if cleaned in {"minimal", "min"}:
        return "minimal"
    if cleaned in {"low", "fast", "light"}:
        return "low"
    if cleaned in {"medium", "med", "standard", "balanced"}:
        return "medium"
    if cleaned in {"high", "deep", "extended", "max", "true", "1", "enabled"}:
        return "high"
    if cleaned in {"auto", "adaptive", "default"}:
        return "auto"
    if fallback_boolean is not None:
        return "high" if fallback_boolean else "off"
    return "auto"


def _build_public_models_from_client(
    discovered: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    seen_names: Set[str] = set()
    seen_ids: Set[str] = set()
    result: List[Dict[str, Any]] = []

    if isinstance(discovered, list):
        for m in discovered:
            if not isinstance(m, dict):
                continue
            model_name = str(m.get("modelName") or "").strip()
            model_id = str(m.get("modelId") or model_name).strip()
            display_name = str(m.get("displayName") or model_name).strip()
            description = str(m.get("description") or "").strip()
            model_number = int(m.get("modelNumber") or 1)
            if not model_name:
                continue
            name_key = model_name.lower()
            id_key = model_id.lower()
            if name_key in seen_names or id_key in seen_ids:
                continue
            seen_names.add(name_key)
            seen_ids.add(id_key)
            category = _classify_category(f"{model_name} {display_name} {description}")
            result.append(
                {
                    "id": model_name,
                    "displayName": display_name,
                    "category": category,
                    "supportsThinking": True,
                    "thinkingModes": ALL_THINKING_MODES,
                    "defaultThinkingMode": _default_thinking_mode_for_category(category),
                    "upstreamModelId": model_id,
                    "modelNumber": model_number,
                    "liveDiscovered": True,
                    "supportsVision": True,
                    "protocols": ALL_PROTOCOLS,
                    "isAvailable": bool(m.get("isAvailable", True)),
                    "isAlias": False,
                    "description": description
                    or f"Live Google account model (upstream ID {model_id}, mode #{model_number}).",
                }
            )

    if result:
        if "gemini-auto" not in seen_names:
            primary = result[0]
            result.append(
                {
                    "id": "gemini-auto",
                    "displayName": "Gemini Auto (Fast Router)",
                    "category": "other",
                    "supportsThinking": True,
                    "thinkingModes": ALL_THINKING_MODES,
                    "defaultThinkingMode": "off",
                    "upstreamModelId": primary["upstreamModelId"],
                    "modelNumber": primary["modelNumber"],
                    "liveDiscovered": primary["liveDiscovered"],
                    "supportsVision": True,
                    "protocols": ALL_PROTOCOLS,
                    "isAvailable": primary["isAvailable"],
                    "isAlias": True,
                    "description": f"Routes automatically via {primary['displayName']} (fast direct mode unless deeper thinking is requested).",
                }
            )
        return result

    for cat_m in REAL_GEMINI_WEB_MODELS:
        model_name = str(cat_m["modelName"])
        model_id = str(cat_m["modelId"])
        display_name = str(cat_m["displayName"])
        description = str(cat_m["description"])
        model_number = int(cat_m["modelNumber"])
        name_key = model_name.lower()
        if name_key in seen_names:
            continue
        is_alias_entry = "→" in display_name
        seen_names.add(name_key)
        seen_ids.add(model_id.lower())
        category = _classify_category(f"{model_name} {display_name} {description}")
        result.append(
            {
                "id": model_name,
                "displayName": display_name,
                "category": category,
                "supportsThinking": True,
                "thinkingModes": ALL_THINKING_MODES,
                "defaultThinkingMode": _default_thinking_mode_for_category(category),
                "upstreamModelId": model_id,
                "modelNumber": model_number,
                "liveDiscovered": False,
                "supportsVision": True,
                "protocols": ALL_PROTOCOLS,
                "isAvailable": True,
                "isAlias": is_alias_entry,
                "description": description,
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


_SSL_CTX = ssl.create_default_context()
_KEEPALIVE_POOL: Dict[Tuple[str, str, int], List[Tuple[float, http.client.HTTPConnection]]] = {}
_POOL_LOCK = threading.Lock()
_MAX_POOL_CONNS_PER_HOST = 12
_MAX_IDLE_CONN_AGE_S = 20.0
_BG_EXECUTOR = concurrent.futures.ThreadPoolExecutor(max_workers=8, thread_name_prefix="gemini_bg")

SESSION_CACHE_TTL_S = 20 * 60  # 20 minutes warm SNlM0e session TTL
MODELS_CACHE_TTL_S = 15 * 60   # 15 minutes otAQ7b model discovery TTL
_SESSION_CACHE: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_MODELS_CACHE: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}
_CACHE_LOCK = threading.Lock()


def _is_pooled_socket_alive(sock: Any) -> bool:
    if sock is None:
        return False
    try:
        readable, _, exceptional = select.select([sock], [], [sock], 0)
        # An idle HTTP/1.1 client socket should never be readable before a request is sent;
        # if it is readable, the remote server has sent FIN (EOF) or closed the connection.
        if readable or exceptional:
            return False
        return True
    except Exception:
        return False


def _checkout_connection(
    scheme: str, host: str, port: int, timeout: int
) -> Tuple[http.client.HTTPConnection, bool]:
    key = (scheme, host, port)
    now = time.time()
    with _POOL_LOCK:
        bucket = _KEEPALIVE_POOL.get(key)
        while bucket:
            last_used, conn = bucket.pop()
            sock = getattr(conn, "sock", None)
            if (
                sock is not None
                and (now - last_used) <= _MAX_IDLE_CONN_AGE_S
                and _is_pooled_socket_alive(sock)
            ):
                try:
                    conn.timeout = timeout
                    sock.settimeout(timeout)
                    return conn, True
                except Exception:
                    pass
            try:
                conn.close()
            except Exception:
                pass
    if scheme == "http":
        return http.client.HTTPConnection(host, port, timeout=timeout), False
    return http.client.HTTPSConnection(host, port, timeout=timeout, context=_SSL_CTX), False


def _return_connection(
    scheme: str,
    host: str,
    port: int,
    conn: http.client.HTTPConnection,
    resp_headers: List[Tuple[str, str]],
) -> None:
    conn_hdr = next(
        (v.lower() for k, v in resp_headers if k.lower() == "connection"),
        "",
    )
    if "close" in conn_hdr or getattr(conn, "sock", None) is None:
        try:
            conn.close()
        except Exception:
            pass
        return
    key = (scheme, host, port)
    now = time.time()
    with _POOL_LOCK:
        bucket = _KEEPALIVE_POOL.setdefault(key, [])
        if len(bucket) < _MAX_POOL_CONNS_PER_HOST:
            bucket.append((now, conn))
            return
    try:
        conn.close()
    except Exception:
        pass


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

    for _ in range(max_redirects + 1):
        parsed = urllib.parse.urlsplit(current_url)
        scheme = parsed.scheme or "https"
        host = parsed.hostname or "gemini.google.com"
        port = parsed.port or (443 if scheme == "https" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        req_headers: Dict[str, str] = {
            "User-Agent": USER_AGENT,
            "Accept": "*/*",
            "Accept-Language": "en-US,en;q=0.9",
            "Connection": "keep-alive",
        }
        if headers:
            req_headers.update(headers)

        cookie_str = format_cookie_header(jar)
        if cookie_str:
            req_headers["Cookie"] = cookie_str

        if body_bytes is not None and "Content-Length" not in req_headers:
            req_headers["Content-Length"] = str(len(body_bytes))

        status_code = 0
        resp_headers: List[Tuple[str, str]] = []
        raw_data = b""

        conn, reused = _checkout_connection(scheme, host, port, timeout)
        returned = False
        try:
            try:
                conn.request(method, path, body=body_bytes, headers=req_headers)
                resp = conn.getresponse()
            except (http.client.HTTPException, OSError):
                try:
                    conn.close()
                except Exception:
                    pass
                if not reused:
                    raise
                conn = (
                    http.client.HTTPConnection(host, port, timeout=timeout)
                    if scheme == "http"
                    else http.client.HTTPSConnection(host, port, timeout=timeout, context=_SSL_CTX)
                )
                conn.request(method, path, body=body_bytes, headers=req_headers)
                resp = conn.getresponse()
            status_code = resp.status
            resp_headers = resp.getheaders()
            raw_data = resp.read()
            _return_connection(scheme, host, port, conn, resp_headers)
            returned = True
        finally:
            if not returned:
                try:
                    conn.close()
                except Exception:
                    pass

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


GEMINI_UPLOAD_AUTH = "Basic c2F2ZXM6cyNMdGhlNmxzd2F2b0RsN3J1d1U="
UPLOAD_ENDPOINT_PRIMARY = "https://content-push.googleapis.com/upload"
DEFAULT_ERROR_REPLIES = (
    "I seem to be encountering an error. Can I try something else for you?",
    "I encountered an error doing what you asked. Could you try again?",
    "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
    "Something went wrong. Please try again.",
    "Sorry, something went wrong. Please try your request again.",
    "Something went wrong.",
)


def _is_temporary_chat_enabled() -> bool:
    raw = str(os.getenv("GEMINI_TEMPORARY", "true")).strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _get_first_response_timeout_s(extended_thinking: bool) -> float:
    raw = os.getenv("GEMINI_FIRST_RESPONSE_TIMEOUT_SECONDS", "").strip()
    if raw:
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return 35.0 if extended_thinking else 20.0


def _get_stream_idle_timeout_s() -> float:
    raw = os.getenv("GEMINI_STREAM_IDLE_TIMEOUT_SECONDS", "").strip()
    if raw:
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            pass
    return 15.0


def _extract_snlm0e(html: str) -> Optional[str]:
    return (
        _extract_regex(html, r'"SNlM0e"\s*:\s*"([^"]+)"')
        or _extract_regex(html, r"'SNlM0e'\s*:\s*'([^']+)'")
        or _extract_regex(html, r'\["SNlM0e"\s*,\s*"([^"]+)"\]')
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
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
        "Cache-Control": "max-age=0",
        "Origin": "https://gemini.google.com",
        "Referer": "https://gemini.google.com/",
        "X-Same-Domain": "1",
    }

    if "NID" not in jar:
        try:
            _https_request_sync("https://www.google.com/", "GET", jar, headers=nav_headers, timeout=12)
        except Exception:
            pass

    def fetch_app_page(slot: str) -> Tuple[int, str, str]:
        prefix = f"/u/{slot}" if slot else ""
        url = f"https://gemini.google.com{prefix}/app?hl=en"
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

    # Probe multi-account slots (/u/0, /u/1, /u/2) BEFORE any fallback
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
        try:
            _https_request_sync("https://gemini.google.com/?hl=en", "GET", jar, headers=nav_headers, timeout=15)
        except Exception:
            pass
        status_code, body, final_url = fetch_app_page(auth_user)
        access_token = _extract_snlm0e(body)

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
        "pctx": _extract_regex(body, r'"Ylro7b"\s*:\s*"([^"]+)"') or "",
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
        used_primary_names: Set[str] = set()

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
            ver_match = re.search(r"\b(\d+(?:\.\d+)?)\b", f"{disp_name} {cat_name}")
            ver_str = ver_match.group(1) if ver_match else None
            d_slug = (
                re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9.]+", "-", disp_name.lower()))
                if disp_name
                else ""
            )
            c_slug = (
                re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9.]+", "-", cat_name.lower()))
                if cat_name
                else ""
            )

            if disp_name:
                aliases.add(disp_name.lower())
                aliases.add(d_slug)
                aliases.add(d_slug if d_slug.startswith("gemini-") else f"gemini-{d_slug}")
            if cat_name:
                aliases.add(cat_name.lower())
                aliases.add(c_slug)
                aliases.add(c_slug if c_slug.startswith("gemini-") else f"gemini-{c_slug}")
                if ver_str and ver_str not in c_slug:
                    aliases.add(f"gemini-{ver_str}-{c_slug}")

            primary_name = f"gemini-{model_id.lower()}"
            if d_slug and ver_str:
                primary_name = d_slug if d_slug.startswith("gemini-") else f"gemini-{d_slug}"
            elif ver_str and c_slug:
                primary_name = f"gemini-{ver_str}-{c_slug}"
            elif d_slug and c_slug and d_slug != c_slug and c_slug not in d_slug:
                primary_name = f"gemini-{d_slug}-{c_slug}"
            elif d_slug:
                primary_name = d_slug if d_slug.startswith("gemini-") else f"gemini-{d_slug}"
            elif c_slug:
                primary_name = c_slug if c_slug.startswith("gemini-") else f"gemini-{c_slug}"

            if primary_name in used_primary_names:
                if c_slug and c_slug not in primary_name:
                    primary_name = f"{primary_name}-{c_slug}"
                if primary_name in used_primary_names:
                    primary_name = f"{primary_name}-{model_id[:6].lower()}"

            used_primary_names.add(primary_name)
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
                    "isAvailable": not unauth,
                    "aliases": list(aliases),
                    "liveDiscovered": True,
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


def _get_fingerprint(active: Dict[str, Any]) -> str:
    fp = str(active.get("fingerprint") or "").strip()
    if fp:
        return fp
    return compute_fingerprint(
        str(active.get("secure_1psid") or ""),
        str(active.get("auth_user") or ""),
    )


def _invalidate_session_cache(fingerprint: Optional[str] = None) -> None:
    with _CACHE_LOCK:
        if fingerprint:
            _SESSION_CACHE.pop(fingerprint, None)
            _MODELS_CACHE.pop(fingerprint, None)
        else:
            _SESSION_CACHE.clear()
            _MODELS_CACHE.clear()


def _get_or_init_session_sync(
    active: Dict[str, Any], force_refresh: bool = False
) -> Tuple[Dict[str, Any], bool]:
    fp = _get_fingerprint(active)
    now = time.time()
    if not force_refresh:
        with _CACHE_LOCK:
            cached = _SESSION_CACHE.get(fp)
            if cached is not None and (now - cached[0]) < SESSION_CACHE_TTL_S:
                # Advance req_id monotonically in the cached entry before cloning
                next_req_id = int(cached[1].get("req_id", 10_000)) + 100_000
                cached[1]["req_id"] = next_req_id
                ctx = copy.deepcopy(cached[1])
                ctx["req_id"] = next_req_id
                return ctx, True

    ctx = _init_session_sync(active)
    with _CACHE_LOCK:
        _SESSION_CACHE[fp] = (now, copy.deepcopy(ctx))
    return ctx, False


def _discover_raw_models_from_rpc_sync(
    ctx: Dict[str, Any], fingerprint: str, strict_errors: bool = False
) -> List[Dict[str, Any]]:
    raw_models: List[Dict[str, Any]] = []
    try:
        batch_body = _batch_execute_sync(ctx, "otAQ7b", "[]")
        account_status, raw_models = _parse_models_from_batch_exec(batch_body)
        if account_status == 1016 and not raw_models:
            _invalidate_session_cache(fingerprint)
            if strict_errors:
                raise GenerationServiceError(
                    "Google session cookies are unauthenticated or expired (1016). Please update them in Cookie Admin.",
                    status_code=401,
                    code="AUTH_ERROR",
                )
        if account_status == 1060 and strict_errors:
            raise GenerationServiceError(
                "Gemini web access is not supported in this server location (1060).",
                status_code=403,
                code="LOCATION_REJECTED",
            )
        if raw_models:
            with _CACHE_LOCK:
                _MODELS_CACHE[fingerprint] = (time.time(), list(raw_models))
    except GenerationServiceError:
        if strict_errors:
            raise
    except Exception:
        raw_models = []
    return raw_models


def _get_cached_or_discover_raw_models_sync(
    ctx: Dict[str, Any],
    fingerprint: str,
    fast_nonblocking: bool = False,
) -> List[Dict[str, Any]]:
    now = time.time()
    with _CACHE_LOCK:
        cached = _MODELS_CACHE.get(fingerprint)
        if cached is not None and (now - cached[0]) < MODELS_CACHE_TTL_S:
            return list(cached[1])

    if fast_nonblocking:
        # zexadev/gemini-web2api-go never blocks StreamGenerate on otAQ7b; route immediately
        # from the curated Nov 2026 model catalog and warm otAQ7b in the background.
        if not os.getenv("VERCEL"):
            try:
                _BG_EXECUTOR.submit(
                    _discover_raw_models_from_rpc_sync,
                    copy.deepcopy(ctx),
                    fingerprint,
                    False,
                )
            except Exception:
                pass
        return []

    return _discover_raw_models_from_rpc_sync(ctx, fingerprint, strict_errors=False)


def _delete_chat_and_persist_bg(
    active: Dict[str, Any],
    ctx: Dict[str, Any],
    cid: Optional[str],
    fingerprint: str,
    is_temporary: bool = True,
) -> None:
    try:
        with _CACHE_LOCK:
            cached = _SESSION_CACHE.get(fingerprint)
            if cached is not None:
                cached[1]["cookies"].update(ctx.get("cookies", {}))
        _persist_rotated_cookies(
            active,
            ctx.get("cookies"),
            detected_auth_user=str(ctx.get("auth_user") or ""),
            force_timestamp_update=False,
        )
    except Exception:
        pass
    # When Temporary Chat (inner[45] = 1) is enabled, Gemini Web never saves the turn to history,
    # so GzXR5e is only needed when GEMINI_TEMPORARY=false.
    if cid and not is_temporary:
        try:
            _batch_execute_sync(ctx, "GzXR5e", json.dumps([cid]))
        except Exception:
            pass


async def reset_persistent_client() -> None:
    _invalidate_session_cache()
    return None


async def prewarm_gemini_session() -> bool:
    active = get_active_cookies()
    if active is None:
        return False

    def _run_prewarm() -> bool:
        try:
            fp = _get_fingerprint(active)
            ctx, _ = _get_or_init_session_sync(active, force_refresh=False)
            _get_cached_or_discover_raw_models_sync(ctx, fp, fast_nonblocking=False)
            return True
        except Exception:
            return False

    return await asyncio.to_thread(_run_prewarm)


async def refresh_cookies_session() -> Dict[str, Any]:
    active = get_active_cookies(force_reload=True)
    if active is None:
        raise GenerationServiceError(
            "No Google session cookies configured to refresh.",
            status_code=400,
            code="COOKIES_MISSING",
        )

    def _run_refresh() -> Dict[str, Any]:
        fp = _get_fingerprint(active)
        # ntthanh2603 refreshSessionHealth pattern: validate /app (SNlM0e) first without forcing RotateCookies
        ctx = _init_session_sync(active)
        with _CACHE_LOCK:
            _SESSION_CACHE[fp] = (time.time(), copy.deepcopy(ctx))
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
        fp = _get_fingerprint(active)
        now = time.time()
        with _CACHE_LOCK:
            cached = _MODELS_CACHE.get(fp)
            if cached is not None and (now - cached[0]) < MODELS_CACHE_TTL_S and cached[1]:
                return _build_public_models_from_client(list(cached[1])), True

        ctx, _ = _get_or_init_session_sync(active, force_refresh=False)
        raw_models = _discover_raw_models_from_rpc_sync(ctx, fp, strict_errors=True)

        _persist_rotated_cookies(
            active,
            ctx["cookies"],
            detected_auth_user=str(ctx.get("auth_user") or ""),
            force_timestamp_update=False,
        )
        return _build_public_models_from_client(raw_models), True

    return await asyncio.to_thread(_run_discover)


def _merge_candidate_pool(live_models: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    # Static catalog first, so canonical names resolve to the curated
    # entries (correct label AND wire params); live otAQ7b models are
    # appended only when both their id and name are unseen. A live-only
    # pool made canonical requests fall back to candidates[0]
    # (gemini-auto) whenever discovery succeeded.
    pool: List[Dict[str, Any]] = [dict(m) for m in REAL_GEMINI_WEB_MODELS]
    seen_ids = {str(m.get("modelId") or "").lower() for m in pool}
    seen_names = {str(m.get("modelName") or "").lower() for m in pool}
    for live in live_models or []:
        lid = str(live.get("modelId") or "").lower()
        lname = str(live.get("modelName") or "").lower()
        if lid and lid not in seen_ids and lname not in seen_names:
            pool.append(dict(live))
            seen_ids.add(lid)
            seen_names.add(lname)
    return pool


def _resolve_wire_thinking_level(mode: str, is_naturally_thinking: bool, lookup: str) -> int:
    if mode in {"off", "low", "minimal"}:
        return 1
    if mode == "medium":
        return 4
    if mode == "high":
        return 2
    return 2 if (is_naturally_thinking or "thinking" in lookup) else 1


def _select_target_model(
    live_models: List[Dict[str, Any]],
    requested_model: str,
    thinking_mode_input: Optional[Union[str, bool]] = None,
    legacy_thinking_flag: Optional[bool] = None,
) -> Tuple[Dict[str, Any], str, bool, str, int]:
    pool = _merge_candidate_pool(live_models)
    available = [m for m in pool if m.get("isAvailable", True)]
    candidates = available if available else pool

    req_raw = (requested_model or "").strip().lower()
    lookup = "gemini-pro" if req_raw == "gemini-advanced" else req_raw
    resolved_mode = normalize_thinking_mode(thinking_mode_input, legacy_thinking_flag)

    matched: Optional[Dict[str, Any]] = None
    if not lookup or lookup in {"default", "auto", "gemini-auto"}:
        matched = next(
            (m for m in candidates if str(m.get("modelName") or "").lower() == "gemini-auto"),
            candidates[0] if candidates else None,
        )
    else:
        for m in candidates:
            m_name = str(m.get("modelName") or "").lower()
            m_id = str(m.get("modelId") or "").lower()
            if lookup in {m_name, m_id}:
                matched = m
                break
        if matched is None:
            for m in candidates:
                aliases = [str(a).lower() for a in m.get("aliases", [])]
                if lookup in aliases:
                    matched = m
                    break

        if matched is None:
            norm = lookup[:-9] if lookup.endswith("-thinking") else lookup
            for m in candidates:
                m_name = str(m.get("modelName") or "").lower()
                aliases = [str(a).lower() for a in m.get("aliases", [])]
                hay = f"{m_name} {m.get('displayName', '')}".lower()
                if m_name == norm or norm in aliases or lookup in hay:
                    matched = m
                    break
            if matched is None:
                for m in candidates:
                    if norm in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower():
                        matched = m
                        break

        if matched is None:
            if "lite" in lookup:
                matched = next(
                    (m for m in candidates if "lite" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()),
                    None,
                )
            elif any(k in lookup for k in ("pro", "neon", "carbon", "argon")):
                matched = next(
                    (
                        m
                        for m in candidates
                        if _classify_category(f"{m.get('modelName', '')} {m.get('displayName', '')}") in {"pro", "research"}
                    ),
                    None,
                )
            elif "thinking" in lookup:
                matched = next(
                    (
                        m
                        for m in candidates
                        if _classify_category(f"{m.get('modelName', '')} {m.get('displayName', '')}") in {"thinking", "pro"}
                    ),
                    None,
                )
            elif "flash" in lookup or "hydrogen" in lookup:
                matched = next(
                    (
                        m
                        for m in candidates
                        if _classify_category(f"{m.get('modelName', '')} {m.get('displayName', '')}") == "flash"
                    ),
                    candidates[0] if candidates else None,
                )

    selected = matched or (candidates[0] if candidates else dict(REAL_GEMINI_WEB_MODELS[0]))
    hay = f"{selected.get('modelName', '')} {selected.get('displayName', '')}".lower()
    is_auto_model = "auto" in hay
    is_flash_without_thinking = "flash" in hay and "thinking" not in hay
    is_naturally_thinking = (
        not is_flash_without_thinking
        and not is_auto_model
        and (
            "thinking" in hay
            or "reasoning" in hay
            or "pro" in hay
            or "neon" in hay
            or "research" in hay
            or "carbon" in hay
            or "argon" in hay
        )
    )

    if resolved_mode in {"minimal", "low"}:
        if not lookup or lookup in {"auto", "gemini-auto"}:
            for m in candidates:
                h = f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
                if "flash" in h and "thinking" in h:
                    selected = m
                    break
    elif resolved_mode == "high":
        if not lookup or lookup in {"auto", "gemini-auto", "thinking", "gemini-thinking"}:
            deep_match = next(
                (
                    m
                    for m in candidates
                    if "thinking" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
                ),
                None,
            ) or next(
                (
                    m
                    for m in candidates
                    if "pro" in f"{m.get('modelName', '')} {m.get('displayName', '')}".lower()
                ),
                None,
            )
            if deep_match is not None:
                selected = deep_match

    think_wire = _resolve_wire_thinking_level(resolved_mode, is_naturally_thinking, lookup)
    extended_thinking = think_wire != 1

    return (
        selected,
        str(selected.get("modelName") or "gemini-2.5-flash"),
        extended_thinking,
        resolved_mode,
        think_wire,
    )


def _build_model_header(
    model: Dict[str, Any],
    client_session_id: str,
    extended_thinking: bool,
    think_wire_override: Optional[int] = None,
) -> Dict[str, str]:
    model_num = int(model.get("modelNumber", 1) or 1)
    model_id = str(model.get("modelId", "") or "")
    think_wire = (
        int(think_wire_override)
        if think_wire_override is not None
        else (2 if extended_thinking else 1)
    )
    raw_cap_field = int(model.get("capacityField", 12) or 12)
    cap_field = 13 if raw_cap_field == 13 else 12
    cap_val = int(model.get("capacity", 1) or 1)
    offset = cap_field - 12
    header_arr: List[Any] = [None] * (17 + offset)
    header_arr[0] = 1
    header_arr[4] = model_id
    header_arr[7] = 0
    header_arr[8] = [4, 5, 6, 8]
    # CapacityField is a one-based protocol field number (12 or 13).
    header_arr[cap_field - 1] = cap_val
    header_arr[14 + offset] = model_num
    header_arr[15 + offset] = think_wire
    header_arr[16 + offset] = client_session_id or str(uuid.uuid4()).upper()
    return {
        MODEL_HEADER_KEY: json.dumps(header_arr, separators=(",", ":")),
        "x-goog-ext-73010989-jspb": "[0]",
        "x-goog-ext-73010990-jspb": "[0,0,0]",
    }


def _validate_upload_url(raw_url: str, endpoint: str) -> bool:
    try:
        u = urllib.parse.urlsplit(raw_url)
        base = urllib.parse.urlsplit(endpoint)
        return u.scheme == "https" and (u.hostname or "").lower() == (base.hostname or "").lower()
    except Exception:
        return False


def _upload_image_sync(ctx: Dict[str, Any], file_path: Path) -> Tuple[str, str, str]:
    ext = file_path.suffix.lower()
    mime = (
        "image/png"
        if ext == ".png"
        else ("image/webp" if ext == ".webp" else ("image/gif" if ext == ".gif" else "image/jpeg"))
    )
    safe_name = re.sub(r'["\r\n]', "_", file_path.name) or "image.jpg"
    raw_bytes = file_path.read_bytes()
    size_str = str(len(raw_bytes))
    push_id = str(ctx.get("push_id") or DEFAULT_PUSH_ID)
    jar = ctx.get("cookies") if isinstance(ctx.get("cookies"), dict) else {}
    # Bind the upload to the session's account slot: without this the
    # file lands on the default account (slot 0) while StreamGenerate
    # runs under /u/{auth_user}, so the file is invisible to the
    # generation session and Google hangs instead of erroring.
    auth_user = str(ctx.get("auth_user") or "").strip()
    start_url = UPLOAD_ENDPOINT_PRIMARY + (
        f"?authuser={auth_user}" if auth_user and auth_user != "0" else ""
    )

    # ntthanh2603 resumable upload against https://content-push.googleapis.com/upload
    upload_headers: Dict[str, str] = {
        "Accept": "*/*",
        "Authorization": GEMINI_UPLOAD_AUTH,
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "Origin": "https://gemini.google.com",
        "Referer": "https://gemini.google.com/",
        "Push-ID": push_id,
        "X-Goog-AuthUser": auth_user or "0",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": size_str,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Tenant-Id": "bard-storage",
    }

    last_status = 0
    for attempt in range(1, 4):
        try:
            start_headers = {**upload_headers, "Size": size_str}
            start_status, start_resp_headers, _, _ = _https_request_sync(
                start_url,
                "POST",
                jar,
                headers=start_headers,
                body=f"File name: {safe_name}".encode("utf-8"),
                timeout=20,
            )
            last_status = start_status
            upload_url = next(
                (
                    val.strip()
                    for name, val in start_resp_headers
                    if name.lower() == "x-goog-upload-url" and val and val.strip()
                ),
                None,
            )
            if (
                200 <= start_status < 300
                and upload_url
                and _validate_upload_url(upload_url, UPLOAD_ENDPOINT_PRIMARY)
            ):
                final_headers = {
                    **start_headers,
                    "Content-Type": mime,
                    "X-Goog-Upload-Command": "upload, finalize",
                    "X-Goog-Upload-Offset": "0",
                }
                fin_status, _, fin_body, _ = _https_request_sync(
                    upload_url,
                    "POST",
                    jar,
                    headers=final_headers,
                    body=raw_bytes,
                    timeout=45,
                )
                last_status = fin_status
                ref = fin_body.strip()
                # A real content-push ref starts with "/". A 200 error
                # page is not a ref — returning it would make
                # StreamGenerate hang on a file it can never resolve.
                if 200 <= fin_status < 300 and ref.startswith("/"):
                    return ref, safe_name, mime

            if last_status not in (408, 425, 429, 500, 502, 503, 504):
                break
        except Exception:
            pass
        if attempt < 3:
            time.sleep(0.4 * attempt)

    # Fallback: Authenticated multipart upload to content-push.googleapis.com/upload
    boundary = f"----GeminiBoundary{uuid.uuid4().hex[:24]}"
    header_part = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{safe_name}"\r\n'
        f"Content-Type: {mime}\r\n\r\n"
    ).encode("utf-8")
    footer_part = f"\r\n--{boundary}--\r\n".encode("utf-8")
    body = header_part + raw_bytes + footer_part

    status_code, _, resp_body, _ = _https_request_sync(
        UPLOAD_ENDPOINT_PRIMARY,
        "POST",
        jar,
        headers={
            "Accept": "*/*",
            "Authorization": GEMINI_UPLOAD_AUTH,
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "Push-ID": push_id,
            "X-Goog-AuthUser": auth_user or "0",
            "X-Tenant-Id": "bard-storage",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        body=body,
        timeout=45,
    )
    ref = resp_body.strip()
    if status_code < 200 or status_code >= 300 or not ref.startswith("/"):
        raise GenerationServiceError(
            f'Failed to upload image "{safe_name}" to Gemini ({status_code or last_status}).',
            status_code=502,
            code="UPLOAD_FAILED",
        )
    return ref, safe_name, mime


def _extract_bard_error(value: Any) -> Tuple[bool, List[int]]:
    codes: List[int] = []
    found = False

    def walk(node: Any) -> None:
        nonlocal found
        if isinstance(node, list):
            for child in node:
                walk(child)
        elif isinstance(node, str):
            if "BardErrorInfo" in node:
                found = True
        elif isinstance(node, int) and not isinstance(node, bool):
            codes.append(node)

    walk(value)
    return found, codes


def _is_canned_error_reply(text: str) -> bool:
    trimmed = text.strip().lower()
    if not trimmed:
        return False
    return any(r.strip().lower() == trimmed for r in DEFAULT_ERROR_REPLIES)


def _extract_request_rejection(item: List[Any]) -> Optional[int]:
    if len(item) < 6:
        return None
    if item[0] != "wrb.fr" or item[2] is not None:
        return None
    status_arr = item[5]
    if not isinstance(status_arr, list) or not status_arr:
        return None
    code = status_arr[0]
    if isinstance(code, int) and not isinstance(code, bool) and code > 0:
        return code
    if isinstance(code, float) and code > 0 and code.is_integer():
        return int(code)
    return None


def _raise_for_rejection_code(code: int) -> None:
    if code == 3:
        raise GenerationServiceError(
            "Gemini Web rejected the request (status 3, invalid argument); shorten the prompt or reduce image count/size.",
            status_code=400,
            code="REQUEST_REJECTED",
        )
    raise GenerationServiceError(
        f"Gemini Web rejected the request (status {code}) without an answer.",
        status_code=502,
        code="RETRYABLE_REJECTED",
    )


def _inspect_frame_line(raw_line: bytes, signals: Dict[str, Any]) -> None:
    line = raw_line.decode("utf-8", errors="replace").strip()
    if line.startswith(")]}'"):
        line = line[4:].strip()
    if not line.startswith("["):
        return
    try:
        root = json.loads(line)
    except Exception:
        return
    if not isinstance(root, list):
        return

    for item in root:
        if not isinstance(item, list) or not item:
            continue
        if item[0] == "e":
            signals["finished"] = True
            continue
        found_bard, codes = _extract_bard_error(item)
        if found_bard:
            signals["bard_err"] = (
                f"Google Gemini Web returned an error (BardErrorInfo code {codes})."
                if codes
                else "Google Gemini Web returned a BardErrorInfo block."
            )
            continue
        rej_code = _extract_request_rejection(item)
        if rej_code is not None:
            signals["reject_code"] = rej_code
            continue
        if len(item) < 3 or not isinstance(item[2], str):
            continue
        try:
            payload = json.loads(item[2])
        except Exception:
            continue
        if isinstance(payload, list):
            if len(payload) > 4 and isinstance(payload[4], list) and payload[4]:
                signals["saw_answer"] = True
            if len(payload) > 2 and isinstance(payload[2], dict) and "7" in payload[2]:
                signals["saw_answer"] = True
        elif isinstance(payload, dict) and "7" in payload:
            signals["saw_answer"] = True


def _https_stream_generate_sync(
    url: str,
    jar: Dict[str, str],
    headers: Dict[str, str],
    body: str,
    first_response_timeout: float = 20.0,
    stream_idle_timeout: float = 15.0,
) -> Tuple[int, List[Tuple[str, str]], str]:
    """
    ntthanh2603 incremental line-by-line StreamGenerate reader (O(N) scanFrames),
    failing fast on BardErrorInfo or RequestRejectedError and stopping immediately on ["e", ...].
    """
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme or "https"
    host = parsed.hostname or "gemini.google.com"
    port = parsed.port or (443 if scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    body_bytes = body.encode("utf-8")
    req_headers: Dict[str, str] = {
        "User-Agent": USER_AGENT,
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Connection": "close",
        **headers,
    }
    cookie_str = format_cookie_header(jar)
    if cookie_str:
        req_headers["Cookie"] = cookie_str
    req_headers["Content-Length"] = str(len(body_bytes))

    status_code = 0
    resp_headers: List[Tuple[str, str]] = []
    full_buf = bytearray()
    scan_offset = 0
    signals: Dict[str, Any] = {
        "finished": False,
        "saw_answer": False,
        "bard_err": None,
        "reject_code": None,
    }

    conn = (
        http.client.HTTPConnection(host, port, timeout=int(first_response_timeout))
        if scheme == "http"
        else http.client.HTTPSConnection(
            host, port, timeout=int(first_response_timeout), context=_SSL_CTX
        )
    )
    try:
        try:
            conn.request("POST", path, body=body_bytes, headers=req_headers)
            resp = conn.getresponse()
        except (TimeoutError, OSError) as req_exc:
            raise GenerationServiceError(
                "Timed out waiting for Gemini StreamGenerate response.",
                status_code=504,
                code="TIMEOUT",
            ) from req_exc

        status_code = resp.status
        resp_headers = resp.getheaders()
        _merge_set_cookie_headers(jar, resp_headers)

        if status_code != 200:
            raw_err = resp.read()
            return status_code, resp_headers, raw_err.decode("utf-8", errors="replace")

        while True:
            sock = getattr(conn, "sock", None)
            wait_timeout = stream_idle_timeout if signals["saw_answer"] else first_response_timeout
            if sock is not None:
                try:
                    sock.settimeout(wait_timeout)
                except Exception:
                    pass

            try:
                if hasattr(resp, "read1"):
                    piece = resp.read1(16384)
                else:
                    piece = resp.read(4096)
            except (TimeoutError, OSError) as read_exc:
                if signals["saw_answer"] and full_buf:
                    break
                raise GenerationServiceError(
                    "Timed out waiting for Gemini StreamGenerate response.",
                    status_code=504,
                    code="TIMEOUT",
                ) from read_exc

            if not piece:
                if scan_offset < len(full_buf):
                    _inspect_frame_line(bytes(full_buf[scan_offset:]), signals)
                    if signals["bard_err"]:
                        raise GenerationServiceError(
                            str(signals["bard_err"]),
                            status_code=502,
                            code="BARD_ERROR",
                        )
                    if signals["reject_code"] is not None:
                        _raise_for_rejection_code(int(signals["reject_code"]))
                break

            full_buf.extend(piece)
            while True:
                nl = full_buf.find(b"\n", scan_offset)
                if nl < 0:
                    break
                _inspect_frame_line(bytes(full_buf[scan_offset:nl]), signals)
                scan_offset = nl + 1
                if signals["bard_err"]:
                    raise GenerationServiceError(
                        str(signals["bard_err"]),
                        status_code=502,
                        code="BARD_ERROR",
                    )
                if signals["reject_code"] is not None:
                    _raise_for_rejection_code(int(signals["reject_code"]))
                if signals["finished"]:
                    break

            if signals["finished"]:
                break
    finally:
        try:
            conn.close()
        except Exception:
            pass

    return status_code, resp_headers, full_buf.decode("utf-8", errors="replace")


def _execute_single_turn_sync(
    prompt: str,
    file_paths: List[Path],
    requested_model: str,
    thinking_mode: Optional[Union[str, bool]] = None,
    extended_thinking: Optional[bool] = None,
    temporary: Optional[bool] = None,
    force_fresh_session: bool = False,
    uploaded_files_cache: Optional[List[Tuple[str, str, str]]] = None,
    fast_mode: bool = False,
) -> Dict[str, Any]:
    active = get_active_cookies()
    if active is None:
        raise GenerationServiceError(
            "Google session cookies are not configured. Sign in to Cookie Admin and paste your Cookie header or 1PSID/1PSIDTS pair.",
            status_code=503,
            code="COOKIES_MISSING",
        )

    fp = _get_fingerprint(active)
    ctx, was_cached_session = _get_or_init_session_sync(active, force_refresh=force_fresh_session)

    # Discover or reuse cached otAQ7b models (cached for 15 min); skip blocking on fast paths
    req_key = (requested_model or "").strip().lower()
    use_nonblocking = bool(
        fast_mode
        or not req_key
        or req_key in {"default", "auto", "gemini-auto", "gemini-3.5-flash-lite", "flash-lite", "lite"}
    )
    raw_models = _get_cached_or_discover_raw_models_sync(
        ctx, fp, fast_nonblocking=use_nonblocking
    )

    selected, model_label, thinking_flag, resolved_mode, think_wire = _select_target_model(
        raw_models, requested_model, thinking_mode, extended_thinking
    )

    req_file_data: Optional[List[Any]] = None
    if file_paths:
        if (
            not force_fresh_session
            and uploaded_files_cache is not None
            and len(uploaded_files_cache) == len(file_paths)
        ):
            uploaded = list(uploaded_files_cache)
        else:
            if len(file_paths) == 1:
                uploaded = [_upload_image_sync(ctx, file_paths[0])]
            else:
                futures = [_BG_EXECUTOR.submit(_upload_image_sync, ctx, p) for p in file_paths]
                uploaded = [f.result() for f in futures]
            if uploaded_files_cache is not None:
                uploaded_files_cache[:] = uploaded
        # ntthanh2603 StreamGenerate file attachment shape: [[[file.ID], file.Name], ...]
        req_file_data = [[[ref], fname] for ref, fname, _ in uploaded]

    cid: Optional[str] = None
    is_temporary = bool(temporary) if temporary is not None else _is_temporary_chat_enabled()
    try:
        reqid = int(ctx["req_id"])
        ctx["req_id"] = reqid + 100_000
        auth_user = str(ctx.get("auth_user") or "")
        prefix = f"/u/{auth_user}" if auth_user else ""

        params: Dict[str, str] = {
            "at": str(ctx["access_token"]),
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
        model_num = int(selected["modelNumber"]) if selected else 1

        # ntthanh2603 81-slot inner request array (inner[79]=modelNumber, inner[80]=thinkingLevel)
        inner_req_list: List[Any] = [None] * 81
        inner_req_list[0] = (
            [prompt, 0, None, req_file_data, None, None, 0] if req_file_data else [prompt]
        )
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
        if is_temporary:
            inner_req_list[45] = 1
        inner_req_list[53] = 0
        inner_req_list[59] = uuid_upper
        inner_req_list[61] = []
        inner_req_list[68] = 1
        inner_req_list[79] = model_num
        inner_req_list[80] = think_wire

        model_headers = (
            _build_model_header(
                selected,
                str(ctx["client_session_id"]),
                thinking_flag,
                think_wire_override=think_wire,
            )
            if selected
            else {}
        )
        inner_json = json.dumps(inner_req_list, separators=(",", ":"))
        outer_json = json.dumps([None, inner_json], separators=(",", ":"))
        form_body = urllib.parse.urlencode(
            {
                "f.req": outer_json,
                "at": str(ctx["access_token"]),
            }
        )

        req_headers: Dict[str, str] = {
            "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
            "Origin": "https://gemini.google.com",
            "Referer": "https://gemini.google.com/",
            "X-Same-Domain": "1",
            "x-goog-ext-525005358-jspb": f'["{uuid_upper}",1]',
            **model_headers,
        }

        first_timeout = _get_first_response_timeout_s(thinking_flag)
        stream_idle_timeout = _get_stream_idle_timeout_s()
        status_code, _, gen_body = _https_stream_generate_sync(
            gen_url,
            ctx["cookies"],
            headers=req_headers,
            body=form_body,
            first_response_timeout=first_timeout,
            stream_idle_timeout=stream_idle_timeout,
        )

        if status_code in (401, 403) and was_cached_session and not force_fresh_session:
            _invalidate_session_cache(fp)
            return _execute_single_turn_sync(
                prompt,
                file_paths,
                requested_model,
                thinking_mode,
                extended_thinking,
                temporary=temporary,
                force_fresh_session=True,
                uploaded_files_cache=uploaded_files_cache,
                fast_mode=fast_mode,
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
        reasoning_labels: List[str] = []

        for part in frames:
            if not isinstance(part, list):
                continue

            found_bard, bard_codes = _extract_bard_error(part)
            if found_bard:
                attach_note = (
                    f" The request included {len(file_paths)} uploaded image(s); an unsupported or corrupted image can also trigger this."
                    if file_paths
                    else ""
                )
                raise GenerationServiceError(
                    f"Google Gemini Web returned an error (BardErrorInfo code {bard_codes}).{attach_note}",
                    status_code=502,
                    code="BARD_ERROR",
                )

            rej_code = _extract_request_rejection(part)
            if rej_code is not None:
                _raise_for_rejection_code(rej_code)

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
                    f"Usage limit exceeded for {model_label} on this Google account (1037). Try gemini-2.5-flash or gemini-3.0-flash.",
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

            if isinstance(part_json, dict):
                field7 = part_json.get("7")
                if isinstance(field7, list) and field7 and isinstance(field7[0], str):
                    cleaned_7 = clean_response_text(field7[0])
                    if cleaned_7:
                        final_text = cleaned_7
                continue

            if not isinstance(part_json, list):
                continue

            # ntthanh2603 thinking status label: payload[2]["7"][5][0]
            if len(part_json) > 2 and isinstance(part_json[2], dict):
                f7 = part_json[2].get("7")
                if isinstance(f7, list) and f7:
                    if isinstance(f7[0], str) and f7[0]:
                        cleaned_f7 = clean_response_text(f7[0])
                        if cleaned_f7:
                            final_text = cleaned_f7
                    elif (
                        len(f7) > 5
                        and isinstance(f7[5], list)
                        and f7[5]
                        and isinstance(f7[5][0], str)
                    ):
                        lbl = f7[5][0].strip()
                        if lbl and (not reasoning_labels or reasoning_labels[-1] != lbl):
                            reasoning_labels.append(lbl)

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

            if (
                len(first_cand) > 37
                and isinstance(first_cand[37], list)
                and first_cand[37]
                and isinstance(first_cand[37][0], list)
                and first_cand[37][0]
                and isinstance(first_cand[37][0][0], str)
            ):
                cleaned_thoughts = clean_response_text(first_cand[37][0][0])
                if cleaned_thoughts and (
                    not reasoning_labels or reasoning_labels[-1] != cleaned_thoughts
                ):
                    reasoning_labels.append(cleaned_thoughts)

        final_thoughts = "\n".join(reasoning_labels)

        if _is_canned_error_reply(final_text):
            raise GenerationServiceError(
                f'Gemini returned a canned error reply: "{final_text}"',
                status_code=502,
                code="RETRYABLE_ERROR_REPLY",
            )

        if not final_text:
            if was_cached_session and not force_fresh_session:
                _invalidate_session_cache(fp)
                return _execute_single_turn_sync(
                    prompt,
                    file_paths,
                    requested_model,
                    thinking_mode,
                    extended_thinking,
                    temporary=temporary,
                    force_fresh_session=True,
                    uploaded_files_cache=uploaded_files_cache,
                )
            raise GenerationServiceError(
                "Gemini returned an empty response. Your cookies may need refreshing in Cookie Admin.",
                status_code=502,
                code="EMPTY_RESPONSE",
            )

        return {
            "text": final_text,
            "thoughts": final_thoughts,
            "model": model_label,
            "thinking_mode": resolved_mode,
            "thinking_enabled": thinking_flag,
            "temporary": is_temporary,
        }
    finally:
        # Persist any rotated cookies in background; GzXR5e is skipped when temporary=True
        if os.getenv("VERCEL"):
            _delete_chat_and_persist_bg(active, ctx, cid, fp, is_temporary=is_temporary)
        else:
            _BG_EXECUTOR.submit(
                _delete_chat_and_persist_bg,
                active,
                copy.deepcopy(ctx),
                cid,
                fp,
                is_temporary,
            )


def _max_retries() -> int:
    try:
        return max(1, min(int(os.getenv("GEMINI_MAX_RETRIES", "3")), 5))
    except ValueError:
        return 3


async def run_stateless_generate(
    prompt: str,
    file_paths: List[Path],
    requested_model: str = "gemini-2.5-flash",
    thinking_mode: Optional[Union[str, bool]] = None,
    extended_thinking: Optional[bool] = None,
    temporary: Optional[bool] = None,
    json_mode: bool = False,
    json_schema: Any = None,
    fast_mode: bool = False,
) -> Dict[str, Any]:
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
    result: Optional[Dict[str, Any]] = None
    uploaded_files_cache: List[Tuple[str, str, str]] = []
    current_temporary = (
        bool(temporary) if temporary is not None else _is_temporary_chat_enabled()
    )

    for attempt in range(1, retries + 1):
        try:
            result = await asyncio.to_thread(
                _execute_single_turn_sync,
                effective_prompt,
                file_paths,
                requested_model,
                thinking_mode,
                extended_thinking,
                current_temporary,
                False,
                uploaded_files_cache,
                fast_mode,
            )
            break
        except GenerationServiceError as exc:
            last_exc = exc
            retryable = exc.code in {
                "TIMEOUT",
                "RETRYABLE_1013",
                "RETRYABLE_REJECTED",
                "RETRYABLE_ERROR_REPLY",
                "EMPTY_RESPONSE",
            } or exc.status_code >= 500
            if not retryable or attempt >= retries:
                raise
            if file_paths and current_temporary:
                current_temporary = False
            await asyncio.sleep(0.35 * attempt)

    if result is None:
        if last_exc is not None:
            raise last_exc
        raise GenerationServiceError("Generation failed.", status_code=500)

    if json_mode:
        valid = extract_valid_json(str(result.get("text") or ""))
        if valid:
            result["text"] = valid
            return result

        repair_prompt = (
            f"{effective_prompt}\n\n"
            "Your previous reply was not valid JSON. Reply again with strict JSON ONLY (no markdown fences, no commentary)."
        )
        try:
            repaired = await asyncio.to_thread(
                _execute_single_turn_sync,
                repair_prompt,
                file_paths,
                requested_model,
                thinking_mode,
                extended_thinking,
                bool(result.get("temporary", current_temporary)),
                False,
                uploaded_files_cache,
                fast_mode,
            )
            valid_repaired = extract_valid_json(str(repaired.get("text") or ""))
            if valid_repaired:
                repaired["text"] = valid_repaired
                if not repaired.get("thoughts") and result.get("thoughts"):
                    repaired["thoughts"] = result["thoughts"]
                return repaired
        except Exception:
            pass

    return result
