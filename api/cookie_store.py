import base64
import hashlib
import json
import os
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

from cryptography.fernet import Fernet, InvalidToken

_EPHEMERAL_KEY_MATERIAL = secrets.token_hex(32)
_SALT = b"gemini-gateway-cookie-store-v1"

# In-memory cache of runtime cookies saved via Cookie Admin
_memory_store: dict[str, str] | None = None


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


def _load_from_disk() -> dict[str, str] | None:
    store_path = _get_store_path()
    if not store_path.is_file():
        return None
    try:
        encrypted = store_path.read_bytes()
        decrypted = _derive_fernet().decrypt(encrypted)
        data = json.loads(decrypted.decode("utf-8"))
        psid = str(data.get("secure_1psid") or "").strip()
        psidts = str(data.get("secure_1psidts") or "").strip()
        updated_at = str(data.get("updated_at") or "").strip()
        if psid and psidts:
            return {
                "secure_1psid": psid,
                "secure_1psidts": psidts,
                "updated_at": updated_at,
            }
    except (InvalidToken, OSError, ValueError, TypeError):
        return None
    return None


def save_cookies(secure_1psid: str, secure_1psidts: str) -> dict[str, str]:
    global _memory_store
    psid = secure_1psid.strip()
    psidts = secure_1psidts.strip()
    if not psid or not psidts:
        raise ValueError("Both __Secure-1PSID and __Secure-1PSIDTS are required.")

    updated_at = datetime.now(timezone.utc).isoformat()
    record = {
        "secure_1psid": psid,
        "secure_1psidts": psidts,
        "updated_at": updated_at,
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
    return {"updated_at": updated_at}


def clear_cookies() -> None:
    global _memory_store
    _memory_store = None
    store_path = _get_store_path()
    if store_path.exists():
        try:
            store_path.unlink()
        except OSError:
            pass


def get_active_cookies() -> tuple[str, str, Literal["admin_store", "env"]] | None:
    global _memory_store
    if _memory_store is None:
        _memory_store = _load_from_disk()

    if _memory_store is not None:
        return (
            _memory_store["secure_1psid"],
            _memory_store["secure_1psidts"],
            "admin_store",
        )

    env_psid = os.getenv("GEMINI_SECURE_1PSID", "").strip()
    env_psidts = os.getenv("GEMINI_SECURE_1PSIDTS", "").strip()
    if env_psid and env_psidts:
        return (env_psid, env_psidts, "env")

    return None


def get_cookie_status() -> dict[str, object]:
    """Return masked status only; never expose raw cookie strings."""
    global _memory_store
    if _memory_store is None:
        _memory_store = _load_from_disk()

    if _memory_store is not None:
        return {
            "configured": True,
            "source": "admin_store",
            "updatedAt": _memory_store.get("updated_at") or None,
        }

    env_psid = os.getenv("GEMINI_SECURE_1PSID", "").strip()
    env_psidts = os.getenv("GEMINI_SECURE_1PSIDTS", "").strip()
    if env_psid and env_psidts:
        return {
            "configured": True,
            "source": "env",
            "updatedAt": None,
        }

    return {
        "configured": False,
        "source": "none",
        "updatedAt": None,
    }
