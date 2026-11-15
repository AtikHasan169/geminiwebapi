import base64
import hashlib
import json
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from cryptography.fernet import Fernet, InvalidToken

_EPHEMERAL_KEY_MATERIAL = secrets.token_hex(32)
_SALT = b"gemini-gateway-cookie-store-v1"

# In-memory cache of runtime cookies saved via Cookie Admin
_memory_store: dict[str, Any] | None = None


def parse_cookie_header(raw_header: str) -> dict[str, str]:
    cleaned = re.sub(r"^cookie:\s*", "", raw_header or "", flags=re.IGNORECASE).strip()
    cookies: dict[str, str] = {}
    for segment in cleaned.split(";"):
        part = segment.strip()
        if not part or "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        value = value.strip()
        if name and value:
            cookies[name] = value
    return cookies


def sanitize_auth_user(auth_user: str | None) -> str:
    cleaned = (auth_user or "").strip()
    return cleaned if cleaned.isdigit() else ""


def compute_fingerprint(psid: str, auth_user: str = "") -> str:
    return hashlib.sha256(f"{psid}|{auth_user}".encode("utf-8")).hexdigest()[:12]


def _get_store_path() -> Path:
    raw = os.getenv("COOKIE_STORE_PATH", "/tmp/gemini_cookie_store.enc").strip()
    return Path(raw or "/tmp/gemini_cookie_store.enc")


def _derive_fernet() -> Fernet:
    material = (
        os.getenv("SESSION_SECRET", "").strip()
        or os.getenv("APP_PASSWORD", "").strip()
        or _EPHEMERAL_KEY_MATERIAL
    )
    dk = hashlib.pbkdf2_hmac("sha256", material.encode("utf-8"), _SALT, 200_000, dklen=32)
    return Fernet(base64.urlsafe_b64encode(dk))


def _normalize_record(data: dict[str, Any]) -> dict[str, Any] | None:
    raw_header = str(data.get("cookie_header") or "").strip()
    mode = str(data.get("mode") or ("header" if raw_header else "pair")).strip()
    if mode not in {"header", "pair"}:
        mode = "header" if raw_header else "pair"

    psid = str(data.get("secure_1psid") or "").strip()
    psidts = str(data.get("secure_1psidts") or "").strip()
    auth_user = sanitize_auth_user(str(data.get("auth_user") or ""))

    if mode == "header" and raw_header:
        parsed = parse_cookie_header(raw_header)
        psid = parsed.get("__Secure-1PSID") or psid
        psidts = parsed.get("__Secure-1PSIDTS") or psidts

    if not psid or (mode == "pair" and not psidts) or (mode == "header" and not raw_header):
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
        decrypted = _derive_fernet().decrypt(encrypted)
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
    resolved_mode = (mode or ("header" if raw_header else "pair")).strip()
    psid = (secure_1psid or "").strip()
    psidts = (secure_1psidts or "").strip()

    if resolved_mode == "header":
        if not raw_header:
            raise ValueError("Cookie header cannot be empty.")
        parsed = parse_cookie_header(raw_header)
        psid = parsed.get("__Secure-1PSID") or psid
        psidts = parsed.get("__Secure-1PSIDTS") or psidts
        if not psid:
            raise ValueError("Cookie header must contain __Secure-1PSID.")
    elif not psid or not psidts:
        raise ValueError("Both __Secure-1PSID and __Secure-1PSIDTS are required.")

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

    store_path = _get_store_path()
    store_path.parent.mkdir(parents=True, exist_ok=True)
    token = _derive_fernet().encrypt(json.dumps(record).encode("utf-8"))
    store_path.write_bytes(token)
    try:
        os.chmod(store_path, 0o600)
    except OSError:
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

    env_header = os.getenv("GEMINI_COOKIES", "").strip()
    env_auth_user = sanitize_auth_user(os.getenv("GEMINI_AUTH_USER", ""))
    if env_header:
        parsed = parse_cookie_header(env_header)
        psid = parsed.get("__Secure-1PSID") or os.getenv("GEMINI_SECURE_1PSID", "").strip()
        psidts = parsed.get("__Secure-1PSIDTS") or os.getenv("GEMINI_SECURE_1PSIDTS", "").strip()
        if psid:
            return {
                "mode": "header",
                "cookie_header": env_header,
                "secure_1psid": psid,
                "secure_1psidts": psidts,
                "auth_user": env_auth_user,
                "updated_at": None,
                "source": "env",
                "fingerprint": compute_fingerprint(psid, env_auth_user),
            }

    env_psid = os.getenv("GEMINI_SECURE_1PSID", "").strip()
    env_psidts = os.getenv("GEMINI_SECURE_1PSIDTS", "").strip()
    if env_psid and env_psidts:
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
    if os.getenv("GEMINI_COOKIES", "").strip():
        return True
    return bool(
        os.getenv("GEMINI_SECURE_1PSID", "").strip()
        and os.getenv("GEMINI_SECURE_1PSIDTS", "").strip()
    )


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
