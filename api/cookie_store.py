import base64
import hashlib
import hmac
import json
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    from cryptography.fernet import Fernet, InvalidToken
except Exception:  # pragma: no cover
    Fernet = None  # type: ignore[assignment]
    InvalidToken = Exception  # type: ignore[assignment]

_EPHEMERAL_KEY_MATERIAL = secrets.token_hex(32)
_SALT = b"gemini-gateway-cookie-store-v1"

# In-memory cache of runtime cookies saved via Cookie Admin
_memory_store: dict[str, Any] | None = None


def clean_single_cookie_value(raw_val: str, cookie_name: str = "") -> str:
    val = (raw_val or "").strip()
    if cookie_name and val.lower().startswith(f"{cookie_name.lower()}="):
        val = val[len(cookie_name) + 1 :].strip()
    if val.endswith(";"):
        val = val[:-1].strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in {'"', "'"}:
        val = val[1:-1].strip()
    return val


def parse_cookie_header(raw_header: str) -> dict[str, str]:
    text = (raw_header or "").strip()
    if not text:
        return {}

    cookies: dict[str, str] = {}

    # 1. Support JSON array (Cookie-Editor / EditThisCookie export) or JSON dict
    if (text.startswith("[") and text.endswith("]")) or (
        text.startswith("{") and text.endswith("}")
    ):
        try:
            parsed_json = json.loads(text)
            if isinstance(parsed_json, list):
                for item in parsed_json:
                    if isinstance(item, dict):
                        name = str(item.get("name") or item.get("key") or "").strip()
                        val = str(item.get("value") or "").strip()
                        if name and val:
                            cookies[name] = val
                if cookies:
                    return cookies
            elif isinstance(parsed_json, dict):
                for k, v in parsed_json.items():
                    if isinstance(v, (str, int, float)) and str(k).strip() and str(v).strip():
                        cookies[str(k).strip()] = str(v).strip()
                if cookies:
                    return cookies
        except Exception:
            pass

    # 2. Support Chrome DevTools Application -> Cookies tab-separated rows or Netscape format
    if "\t" in text:
        for line in text.splitlines():
            line_str = line.strip()
            if not line_str or line_str.startswith("#"):
                continue
            cols = [c.strip() for c in line_str.split("\t")]
            if len(cols) >= 7 and ("google" in cols[0].lower() or cols[0].startswith(".")):
                # Netscape format: domain, flag, path, secure, expiration, name, value
                if cols[5] and cols[6]:
                    cookies[cols[5]] = cols[6]
                    continue
            if len(cols) >= 2 and "=" not in cols[0]:
                # DevTools table format: Name \t Value \t Domain ...
                name, val = cols[0], cols[1]
                if name and val and not name.lower().startswith("name"):
                    cookies[name] = val
        if cookies:
            return cookies

    # 3. Standard Cookie header string (single or multi-line)
    for raw_line in text.splitlines():
        line = re.sub(r"^cookie\s*:\s*", "", raw_line.strip(), flags=re.IGNORECASE).strip()
        if not line:
            continue
        for segment in line.split(";"):
            part = segment.strip()
            if not part or "=" not in part:
                continue
            name, value = part.split("=", 1)
            name = name.strip()
            value = clean_single_cookie_value(value)
            if name and value:
                cookies[name] = value

    return cookies


def format_cookie_header(cookies: dict[str, str]) -> str:
    return "; ".join(f"{k}={v}" for k, v in cookies.items() if k and v)


def sanitize_auth_user(auth_user: str | None) -> str:
    cleaned = (auth_user or "").strip()
    m = re.search(r"/u/(\d+)", cleaned)
    if m:
        return m.group(1)
    return cleaned if cleaned.isdigit() else ""


def compute_fingerprint(psid: str, auth_user: str = "") -> str:
    return hashlib.sha256(f"{psid}|{auth_user}".encode("utf-8")).hexdigest()[:12]


def _get_store_path() -> Path:
    raw = os.getenv("COOKIE_STORE_PATH", "/tmp/gemini_cookie_store.enc").strip()
    return Path(raw or "/tmp/gemini_cookie_store.enc")


def _get_secret_material() -> str:
    for key in (
        "COOKIE_ENCRYPTION_SECRET",
        "SESSION_SECRET",
        "APP_PASSWORD",
        "ADMIN_PASSWORD",
        "GATEWAY_PASSWORD",
        "VITE_APP_PASSWORD",
    ):
        val = os.getenv(key, "").strip()
        if val:
            return val
    return _EPHEMERAL_KEY_MATERIAL


def _derive_key_bytes() -> bytes:
    material = _get_secret_material()
    return hashlib.pbkdf2_hmac("sha256", material.encode("utf-8"), _SALT, 200_000, dklen=32)


def _encrypt_bytes(plaintext: bytes) -> bytes:
    key = _derive_key_bytes()
    if Fernet is not None:
        return Fernet(base64.urlsafe_b64encode(key)).encrypt(plaintext)
    nonce = secrets.token_bytes(16)
    stream = b"".join(
        hashlib.sha256(key + nonce + idx.to_bytes(4, "big")).digest()
        for idx in range((len(plaintext) // 32) + 1)
    )[: len(plaintext)]
    cipher = bytes(a ^ b for a, b in zip(plaintext, stream))
    mac = hmac.new(key, nonce + cipher, hashlib.sha256).digest()
    return b"STD1:" + base64.urlsafe_b64encode(nonce + mac + cipher)


def _decrypt_bytes(token: bytes) -> bytes:
    key = _derive_key_bytes()
    if token.startswith(b"STD1:"):
        raw = base64.urlsafe_b64decode(token[5:])
        if len(raw) < 48:
            raise ValueError("Corrupted cookie store payload.")
        nonce, mac, cipher = raw[:16], raw[16:48], raw[48:]
        expected = hmac.new(key, nonce + cipher, hashlib.sha256).digest()
        if not hmac.compare_digest(mac, expected):
            raise ValueError("Cookie store signature mismatch.")
        stream = b"".join(
            hashlib.sha256(key + nonce + idx.to_bytes(4, "big")).digest()
            for idx in range((len(cipher) // 32) + 1)
        )[: len(cipher)]
        return bytes(a ^ b for a, b in zip(cipher, stream))
    if Fernet is not None:
        return Fernet(base64.urlsafe_b64encode(key)).decrypt(token)
    raise ValueError("Cannot decrypt Fernet token without cryptography package.")


def _normalize_record(data: dict[str, Any]) -> dict[str, Any] | None:
    raw_header = str(data.get("cookie_header") or "").strip()
    mode = str(data.get("mode") or ("header" if raw_header else "pair")).strip()
    if mode not in {"header", "pair"}:
        mode = "header" if raw_header else "pair"

    psid = clean_single_cookie_value(str(data.get("secure_1psid") or ""), "__Secure-1PSID")
    psidts = clean_single_cookie_value(str(data.get("secure_1psidts") or ""), "__Secure-1PSIDTS")
    auth_user = sanitize_auth_user(str(data.get("auth_user") or ""))

    if not raw_header and (";" in psid or "\t" in psid or psid.startswith(("[", "{"))):
        raw_header = psid
        mode = "header"
        psid = ""

    if raw_header:
        parsed = parse_cookie_header(raw_header)
        psid = parsed.get("__Secure-1PSID") or psid
        psidts = parsed.get("__Secure-1PSIDTS") or psidts
        if parsed and mode == "header":
            raw_header = format_cookie_header(parsed)

    if not psid:
        return None

    updated_at = str(data.get("updated_at") or "").strip()
    last_refreshed_at = str(data.get("last_refreshed_at") or updated_at).strip()
    return {
        "mode": mode,
        "cookie_header": raw_header if mode == "header" else "",
        "secure_1psid": psid,
        "secure_1psidts": psidts,
        "auth_user": auth_user,
        "updated_at": updated_at,
        "last_refreshed_at": last_refreshed_at,
    }


def _load_from_disk() -> dict[str, Any] | None:
    store_path = _get_store_path()
    if not store_path.is_file():
        return None
    try:
        encrypted = store_path.read_bytes()
        decrypted = _decrypt_bytes(encrypted)
        data = json.loads(decrypted.decode("utf-8"))
        if isinstance(data, dict):
            return _normalize_record(data)
    except (InvalidToken, OSError, ValueError, TypeError):
        return None
    return None


def save_cookies(
    secure_1psid: str = "",
    secure_1psidts: str = "",
    cookie_header: str = "",
    mode: str | None = None,
    auth_user: str = "",
    updated_at: str | None = None,
    last_refreshed_at: str | None = None,
) -> dict[str, Any]:
    global _memory_store
    raw_header = (cookie_header or "").strip()
    psid = clean_single_cookie_value(secure_1psid, "__Secure-1PSID")
    psidts = clean_single_cookie_value(secure_1psidts, "__Secure-1PSIDTS")

    # Auto-detect if user pasted a full cookie header or JSON export into the 1PSID box
    if not raw_header and (";" in psid or "\t" in psid or psid.startswith(("[", "{"))):
        raw_header = psid
        mode = "header"
        psid = ""

    resolved_mode = (mode or ("header" if raw_header else "pair")).strip()

    if resolved_mode == "header":
        if not raw_header:
            raise ValueError("Cookie header cannot be empty.")
        parsed = parse_cookie_header(raw_header)
        psid = parsed.get("__Secure-1PSID") or psid
        psidts = parsed.get("__Secure-1PSIDTS") or psidts
        if not psid:
            raise ValueError(
                "Cookie header is missing __Secure-1PSID. Copy the full Cookie header from an authenticated gemini.google.com request."
            )
        raw_header = format_cookie_header(parsed) if parsed else raw_header
    elif not psid:
        raise ValueError("__Secure-1PSID is required.")

    now_iso = datetime.now(timezone.utc).isoformat()
    final_updated_at = (updated_at or "").strip() or now_iso
    final_refreshed_at = (last_refreshed_at or "").strip() or now_iso
    record = {
        "mode": resolved_mode,
        "cookie_header": raw_header if resolved_mode == "header" else "",
        "secure_1psid": psid,
        "secure_1psidts": psidts,
        "auth_user": sanitize_auth_user(auth_user),
        "updated_at": final_updated_at,
        "last_refreshed_at": final_refreshed_at,
    }

    try:
        store_path = _get_store_path()
        store_path.parent.mkdir(parents=True, exist_ok=True)
        token = _encrypt_bytes(json.dumps(record).encode("utf-8"))
        store_path.write_bytes(token)
        try:
            os.chmod(store_path, 0o600)
        except OSError:
            pass
    except OSError:
        # Even if filesystem is read-only, retain in-memory store for current worker
        pass

    _memory_store = record
    return {"updated_at": final_updated_at, "last_refreshed_at": final_refreshed_at}


def clear_cookies() -> None:
    global _memory_store
    _memory_store = None
    store_path = _get_store_path()
    if store_path.exists():
        try:
            store_path.unlink()
        except OSError:
            pass


def _get_env_cookie_header() -> str:
    for key in ("GEMINI_COOKIES", "GEMINI_COOKIE_HEADER"):
        val = os.getenv(key, "").strip()
        if val:
            return val
    return ""


def _get_env_psid() -> str:
    for key in ("GEMINI_SECURE_1PSID", "GEMINI_COOKIE_1PSID"):
        val = clean_single_cookie_value(os.getenv(key, ""), "__Secure-1PSID")
        if val:
            return val
    return ""


def _get_env_psidts() -> str:
    for key in ("GEMINI_SECURE_1PSIDTS", "GEMINI_COOKIE_1PSIDTS"):
        val = clean_single_cookie_value(os.getenv(key, ""), "__Secure-1PSIDTS")
        if val:
            return val
    return ""


def _get_env_auth_user() -> str:
    for key in ("GEMINI_AUTH_USER", "GEMINI_ACCOUNT_INDEX"):
        val = sanitize_auth_user(os.getenv(key, ""))
        if val:
            return val
    return ""


def get_active_cookies() -> dict[str, Any] | None:
    global _memory_store
    if _memory_store is None:
        _memory_store = _load_from_disk()

    if _memory_store is not None:
        return {
            **_memory_store,
            "source": "admin_store",
            "fingerprint": compute_fingerprint(
                _memory_store["secure_1psid"], _memory_store.get("auth_user", "")
            ),
        }

    env_header = _get_env_cookie_header()
    env_auth_user = _get_env_auth_user()
    if env_header:
        parsed = parse_cookie_header(env_header)
        psid = parsed.get("__Secure-1PSID") or _get_env_psid()
        psidts = parsed.get("__Secure-1PSIDTS") or _get_env_psidts()
        if psid:
            return {
                "mode": "header",
                "cookie_header": format_cookie_header(parsed) if parsed else env_header,
                "secure_1psid": psid,
                "secure_1psidts": psidts,
                "auth_user": env_auth_user,
                "updated_at": None,
                "source": "env",
                "fingerprint": compute_fingerprint(psid, env_auth_user),
            }

    env_psid = _get_env_psid()
    env_psidts = _get_env_psidts()
    if env_psid:
        return {
            "mode": "pair",
            "cookie_header": "",
            "secure_1psid": env_psid,
            "secure_1psidts": env_psidts,
            "auth_user": env_auth_user,
            "updated_at": None,
            "source": "env",
            "fingerprint": compute_fingerprint(env_psid, env_auth_user),
        }

    return None


def has_env_fallback_cookies() -> bool:
    if _get_env_cookie_header():
        return True
    return bool(_get_env_psid())


def get_cookie_status() -> dict[str, Any]:
    """Return masked status only; never expose raw cookie strings."""
    is_vercel = bool(os.getenv("VERCEL"))
    runtime_name = "vercel" if is_vercel else "python"
    env_fallback = has_env_fallback_cookies()

    active = get_active_cookies()
    if active is None:
        return {
            "configured": False,
            "source": "none",
            "mode": None,
            "authUser": "",
            "fingerprint": None,
            "updatedAt": None,
            "lastRefreshedAt": None,
            "ephemeralStorage": is_vercel,
            "runtime": runtime_name,
            "envFallbackConfigured": env_fallback,
        }

    return {
        "configured": True,
        "source": active["source"],
        "mode": active["mode"],
        "authUser": active.get("auth_user", ""),
        "fingerprint": active.get("fingerprint"),
        "updatedAt": active.get("updated_at") or None,
        "lastRefreshedAt": active.get("last_refreshed_at") or active.get("updated_at") or None,
        "ephemeralStorage": is_vercel,
        "runtime": runtime_name,
        "envFallbackConfigured": env_fallback,
    }
