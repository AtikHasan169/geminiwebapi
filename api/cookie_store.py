import base64
import copy
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

try:
    from cryptography.fernet import Fernet, InvalidToken
except Exception:  # pragma: no cover
    Fernet = None  # type: ignore[assignment]
    InvalidToken = Exception  # type: ignore[assignment]

try:
    from pymongo import MongoClient
except Exception:  # pragma: no cover
    MongoClient = None  # type: ignore[assignment]

logger = logging.getLogger("gemini_gateway")

_EPHEMERAL_KEY_MATERIAL = secrets.token_hex(32)
_SALT = b"gemini-gateway-cookie-store-v1"
_MONGO_DOC_ID = "active_session"
_MONGO_COLLECTION = "cookie_sessions"
_MONGO_USAGE_DOC_ID = "gateway_usage_state"
_MONGO_USAGE_COLLECTION = "usage_limits"

DEFAULT_MODEL_LIMITS: Dict[str, Dict[str, int]] = {
    "gemini-3.6-flash": {"rpmLimit": 30, "rpdLimit": 500},
    "gemini-3.5-flash-lite": {"rpmLimit": 60, "rpdLimit": 1000},
    "gemini-4-hydrogen": {"rpmLimit": 30, "rpdLimit": 500},
    "gemini-4-neon": {"rpmLimit": 15, "rpdLimit": 150},
    "gemini-4-carbon": {"rpmLimit": 10, "rpdLimit": 100},
    "gemini-2.5-flash": {"rpmLimit": 30, "rpdLimit": 500},
    "gemini-2.5-pro": {"rpmLimit": 15, "rpdLimit": 150},
    "gemini-2.5-flash-thinking": {"rpmLimit": 15, "rpdLimit": 200},
    "gemini-3.0-flash": {"rpmLimit": 30, "rpdLimit": 500},
    "gemini-3.0-pro": {"rpmLimit": 15, "rpdLimit": 150},
    "gemini-3.0-flash-thinking": {"rpmLimit": 15, "rpdLimit": 200},
    "gemini-deep-research": {"rpmLimit": 5, "rpdLimit": 50},
}

# In-memory cache of runtime cookies saved via Cookie Admin
_memory_store: Optional[Dict[str, Any]] = None
_memory_backend: str = "none"

# In-memory cache of usage limits & counters
_usage_memory_state: Optional[Dict[str, Any]] = None
_usage_storage_backend: str = "file"

# Cached MongoClient instance across warm serverless invocations
_mongo_client: Any = None
_mongo_client_uri: str = ""
_last_mongo_error: Optional[str] = None
_last_mongo_connected: bool = False


def clean_single_cookie_value(raw_val: str, cookie_name: str = "") -> str:
    val = (raw_val or "").strip()
    if cookie_name and val.lower().startswith(f"{cookie_name.lower()}="):
        val = val[len(cookie_name) + 1 :].strip()
    if val.endswith(";"):
        val = val[:-1].strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in {'"', "'"}:
        val = val[1:-1].strip()
    return val


def _clean_env_value(raw: Optional[str]) -> str:
    val = (raw or "").strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in {'"', "'"}:
        val = val[1:-1].strip()
    return val


def get_mongo_uri() -> str:
    for key in ("MONGODB_URI", "MONGO_URL", "MONGO_URI", "MONGODB_URL"):
        val = _clean_env_value(os.getenv(key, ""))
        if val:
            return val
    return ""


def get_mongo_db_name(uri: str = "") -> str:
    explicit = _clean_env_value(os.getenv("MONGODB_DB_NAME", "")) or _clean_env_value(
        os.getenv("MONGODB_DATABASE", "")
    )
    if explicit:
        return explicit
    target_uri = uri or get_mongo_uri()
    if target_uri:
        try:
            parsed = urlparse(target_uri)
            path_db = (parsed.path or "").lstrip("/").split("/")[0].strip()
            if path_db:
                return path_db
        except Exception:
            pass
    return "gemini_gateway"


def _get_mongo_db() -> Optional[Any]:
    global _mongo_client, _mongo_client_uri, _last_mongo_error, _last_mongo_connected
    uri = get_mongo_uri()
    if not uri:
        _last_mongo_connected = False
        _last_mongo_error = None
        return None
    if MongoClient is None:
        _last_mongo_connected = False
        _last_mongo_error = "pymongo package is not installed in this Python runtime."
        return None

    try:
        if _mongo_client is None or _mongo_client_uri != uri:
            _mongo_client = MongoClient(
                uri,
                serverSelectionTimeoutMS=3500,
                connectTimeoutMS=3500,
                socketTimeoutMS=5000,
                retryWrites=True,
            )
            _mongo_client_uri = uri
        db_name = get_mongo_db_name(uri)
        return _mongo_client[db_name]
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]
        logger.warning("MongoDB client initialization failed: %s", _last_mongo_error)
        return None


def _get_mongo_collection() -> Optional[Any]:
    db = _get_mongo_db()
    if db is None:
        return None
    return db[_MONGO_COLLECTION]


def _get_mongo_usage_collection() -> Optional[Any]:
    db = _get_mongo_db()
    if db is None:
        return None
    return db[_MONGO_USAGE_COLLECTION]


def check_mongo_connection() -> bool:
    global _last_mongo_connected, _last_mongo_error
    coll = _get_mongo_collection()
    if coll is None:
        return False
    if _last_mongo_connected:
        return True
    try:
        coll.database.command("ping")
        _last_mongo_connected = True
        _last_mongo_error = None
        return True
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]
        return False


def parse_cookie_header(raw_header: str) -> Dict[str, str]:
    text = (raw_header or "").strip()
    if not text:
        return {}

    cookies: Dict[str, str] = {}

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

    if "\t" in text:
        for line in text.splitlines():
            line_str = line.strip()
            if not line_str or line_str.startswith("#"):
                continue
            cols = [c.strip() for c in line_str.split("\t")]
            if len(cols) >= 7 and ("google" in cols[0].lower() or cols[0].startswith(".")):
                if cols[5] and cols[6]:
                    cookies[cols[5]] = cols[6]
                    continue
            if len(cols) >= 2 and "=" not in cols[0]:
                name, val = cols[0], cols[1]
                if name and val and not name.lower().startswith("name"):
                    cookies[name] = val
        if cookies:
            return cookies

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


def format_cookie_header(cookies: Dict[str, str]) -> str:
    return "; ".join(f"{k}={v}" for k, v in cookies.items() if k and v)


def sanitize_auth_user(auth_user: Optional[str]) -> str:
    cleaned = (auth_user or "").strip()
    m = re.search(r"/u/(\d+)", cleaned)
    if m:
        return m.group(1)
    return cleaned if cleaned.isdigit() else ""


def compute_fingerprint(psid: str, auth_user: str = "") -> str:
    return hashlib.sha256(f"{psid}|{auth_user}".encode("utf-8")).hexdigest()[:12]


def _get_store_path() -> Path:
    raw = os.getenv("COOKIE_STORE_PATH", "").strip()
    if raw:
        return Path(raw)
    railway_vol = os.getenv("RAILWAY_VOLUME_MOUNT_PATH", "").strip()
    if railway_vol:
        return Path(railway_vol) / "gemini_cookie_store.enc"
    return Path("/tmp/gemini_cookie_store.enc")


def _get_usage_store_path() -> Path:
    raw = os.getenv("USAGE_STORE_PATH", "").strip()
    if raw:
        return Path(raw)
    railway_vol = os.getenv("RAILWAY_VOLUME_MOUNT_PATH", "").strip()
    if railway_vol:
        return Path(railway_vol) / "gemini_usage_store.json"
    return Path("/tmp/gemini_usage_store.json")


def _get_secret_material() -> str:
    for key in (
        "COOKIE_ENCRYPTION_SECRET",
        "SESSION_SECRET",
        "APP_PASSWORD",
        "ADMIN_PASSWORD",
        "GATEWAY_PASSWORD",
        "VITE_APP_PASSWORD",
    ):
        val = _clean_env_value(os.getenv(key, ""))
        if val:
            return val
    return _EPHEMERAL_KEY_MATERIAL


def _derive_key_bytes() -> bytes:
    material = _get_secret_material()
    return hashlib.pbkdf2_hmac("sha256", material.encode("utf-8"), _SALT, 200_000, dklen=32)


def _encrypt_bytes(plaintext: bytes) -> bytes:
    key = _derive_key_bytes()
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
        raw_b64 = token[5:].strip()
        raw_b64 += b"=" * (-len(raw_b64) % 4)
        raw = base64.urlsafe_b64decode(raw_b64)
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


def _normalize_record(data: Dict[str, Any]) -> Optional[Dict[str, Any]]:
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


def _load_from_mongo() -> Optional[Dict[str, Any]]:
    global _last_mongo_connected, _last_mongo_error
    coll = _get_mongo_collection()
    if coll is None:
        return None
    try:
        doc = coll.find_one({"_id": _MONGO_DOC_ID})
        _last_mongo_connected = True
        _last_mongo_error = None
        if not doc or not isinstance(doc, dict):
            return None
        enc_payload = doc.get("encrypted_payload")
        if isinstance(enc_payload, str) and enc_payload.strip():
            decrypted = _decrypt_bytes(enc_payload.strip().encode("utf-8"))
            data = json.loads(decrypted.decode("utf-8"))
            if isinstance(data, dict):
                return _normalize_record(data)
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]
        logger.warning("Failed to load cookies from MongoDB: %s", _last_mongo_error)
    return None


def _save_to_mongo(record: Dict[str, Any], encrypted_token: bytes) -> bool:
    global _last_mongo_connected, _last_mongo_error
    coll = _get_mongo_collection()
    if coll is None:
        return False
    try:
        fingerprint = compute_fingerprint(record["secure_1psid"], record.get("auth_user", ""))
        coll.update_one(
            {"_id": _MONGO_DOC_ID},
            {
                "$set": {
                    "encrypted_payload": encrypted_token.decode("utf-8"),
                    "mode": record["mode"],
                    "auth_user": record.get("auth_user", ""),
                    "fingerprint": fingerprint,
                    "updated_at": record["updated_at"],
                    "last_refreshed_at": record["last_refreshed_at"],
                }
            },
            upsert=True,
        )
        _last_mongo_connected = True
        _last_mongo_error = None
        return True
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]
        logger.warning("Failed to save cookies to MongoDB: %s", _last_mongo_error)
        return False


def _clear_from_mongo() -> None:
    global _last_mongo_connected, _last_mongo_error
    coll = _get_mongo_collection()
    if coll is None:
        return
    try:
        coll.delete_one({"_id": _MONGO_DOC_ID})
        _last_mongo_connected = True
        _last_mongo_error = None
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]


def _load_from_disk() -> Optional[Dict[str, Any]]:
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
    mode: Optional[str] = None,
    auth_user: str = "",
    updated_at: Optional[str] = None,
    last_refreshed_at: Optional[str] = None,
) -> Dict[str, Any]:
    global _memory_store, _memory_backend
    raw_header = (cookie_header or "").strip()
    psid = clean_single_cookie_value(secure_1psid, "__Secure-1PSID")
    psidts = clean_single_cookie_value(secure_1psidts, "__Secure-1PSIDTS")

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

    token = _encrypt_bytes(json.dumps(record).encode("utf-8"))
    saved_mongo = _save_to_mongo(record, token)

    try:
        store_path = _get_store_path()
        store_path.parent.mkdir(parents=True, exist_ok=True)
        store_path.write_bytes(token)
        try:
            os.chmod(store_path, 0o600)
        except OSError:
            pass
    except OSError:
        pass

    _memory_store = record
    _memory_backend = "mongodb" if saved_mongo else "file"
    return {
        "updated_at": final_updated_at,
        "last_refreshed_at": final_refreshed_at,
        "storage_backend": _memory_backend,
    }


def clear_cookies() -> None:
    global _memory_store, _memory_backend
    _memory_store = None
    _memory_backend = "none"
    _clear_from_mongo()
    store_path = _get_store_path()
    if store_path.exists():
        try:
            store_path.unlink()
        except OSError:
            pass


def _get_env_cookie_header() -> str:
    for key in ("GEMINI_COOKIES", "GEMINI_COOKIE_HEADER"):
        val = _clean_env_value(os.getenv(key, ""))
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


_memory_store_loaded_at: float = 0.0
_MONGO_COOKIE_SYNC_TTL_S: float = 15.0


def get_active_cookies(force_reload: bool = False) -> Optional[Dict[str, Any]]:
    global _memory_store, _memory_backend, _memory_store_loaded_at
    now = time.time()
    should_sync_mongo = (
        force_reload
        or _memory_store is None
        or (bool(get_mongo_uri()) and (now - _memory_store_loaded_at) >= _MONGO_COOKIE_SYNC_TTL_S)
    )
    if should_sync_mongo:
        mongo_record = _load_from_mongo()
        if mongo_record is not None:
            _memory_store = mongo_record
            _memory_backend = "mongodb"
            _memory_store_loaded_at = now
        elif _memory_store is None:
            disk_record = _load_from_disk()
            if disk_record is not None:
                _memory_store = disk_record
                _memory_backend = "file"
                _memory_store_loaded_at = now

    if _memory_store is not None:
        return {
            **_memory_store,
            "source": "admin_store",
            "storage_backend": _memory_backend if _memory_backend in {"mongodb", "file"} else "file",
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
                "storage_backend": "env",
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
            "storage_backend": "env",
            "fingerprint": compute_fingerprint(env_psid, env_auth_user),
        }

    return None


def has_env_fallback_cookies() -> bool:
    if _get_env_cookie_header():
        return True
    return bool(_get_env_psid())


def get_cookie_status() -> Dict[str, Any]:
    """Return masked status only; never expose raw cookie strings."""
    is_vercel = bool(os.getenv("VERCEL"))
    runtime_name = "vercel" if is_vercel else "python"
    env_fallback = has_env_fallback_cookies()
    mongo_configured = bool(get_mongo_uri())

    active = get_active_cookies()
    mongo_connected = check_mongo_connection() if mongo_configured else False

    if active is None:
        return {
            "configured": False,
            "source": "none",
            "storageBackend": "mongodb" if mongo_connected else "none",
            "mongoConfigured": mongo_configured,
            "mongoConnected": mongo_connected,
            "mongoError": _last_mongo_error if mongo_configured and not mongo_connected else None,
            "mode": None,
            "authUser": "",
            "fingerprint": None,
            "updatedAt": None,
            "lastRefreshedAt": None,
            "ephemeralStorage": is_vercel and not mongo_connected,
            "runtime": runtime_name,
            "envFallbackConfigured": env_fallback,
        }

    storage_backend = str(active.get("storage_backend") or ("mongodb" if mongo_connected else "file"))
    return {
        "configured": True,
        "source": active["source"],
        "storageBackend": storage_backend,
        "mongoConfigured": mongo_configured,
        "mongoConnected": mongo_connected,
        "mongoError": _last_mongo_error if mongo_configured and not mongo_connected else None,
        "mode": active["mode"],
        "authUser": active.get("auth_user", ""),
        "fingerprint": active.get("fingerprint"),
        "updatedAt": active.get("updated_at") or None,
        "lastRefreshedAt": active.get("last_refreshed_at") or active.get("updated_at") or None,
        "ephemeralStorage": is_vercel and not mongo_connected,
        "runtime": runtime_name,
        "envFallbackConfigured": env_fallback,
    }


# ==============================================================================
# Gateway Usage Limits & Per-Model Quota Tracking (MongoDB + Local Fallback)
# ==============================================================================


def _default_limit_for_model(model_id: str) -> Dict[str, int]:
    key = (model_id or "").strip().lower()
    if key in DEFAULT_MODEL_LIMITS:
        return dict(DEFAULT_MODEL_LIMITS[key])
    if "research" in key or "deep" in key:
        return {"rpmLimit": 5, "rpdLimit": 50}
    if "pro" in key or "thinking" in key:
        return {"rpmLimit": 15, "rpdLimit": 150}
    return {"rpmLimit": 30, "rpdLimit": 500}


def _build_default_usage_state() -> Dict[str, Any]:
    now_dt = datetime.now(timezone.utc)
    day_str = now_dt.strftime("%Y-%m-%d")
    min_slot = int(time.time() // 60)
    return {
        "config": {
            "enabled": True,
            "rpmLimit": int(os.getenv("RATE_LIMIT_RPM", "60") or 60),
            "rpdLimit": int(os.getenv("RATE_LIMIT_RPD", "1500") or 1500),
            "tpmLimit": int(os.getenv("RATE_LIMIT_TPM", "250000") or 250000),
            "tpdLimit": int(os.getenv("RATE_LIMIT_TPD", "2000000") or 2000000),
            "modelLimits": {k: dict(v) for k, v in DEFAULT_MODEL_LIMITS.items()},
        },
        "updatedAt": None,
        "dayUtc": day_str,
        "minuteSlot": min_slot,
        "global": {
            "requestsThisMinute": 0,
            "requestsToday": 0,
            "tokensThisMinute": 0,
            "tokensToday": 0,
            "totalRequestsAllTime": 0,
        },
        "models": {},
    }


def _roll_usage_windows(state: Dict[str, Any]) -> bool:
    now_ts = time.time()
    now_dt = datetime.fromtimestamp(now_ts, tz=timezone.utc)
    day_str = now_dt.strftime("%Y-%m-%d")
    min_slot = int(now_ts // 60)
    changed = False

    cfg = state.setdefault("config", {})
    cfg.setdefault("enabled", True)
    cfg.setdefault("rpmLimit", 60)
    cfg.setdefault("rpdLimit", 1500)
    cfg.setdefault("tpmLimit", 250000)
    cfg.setdefault("tpdLimit", 2000000)
    model_limits = cfg.setdefault("modelLimits", {})
    for mid, mdef in DEFAULT_MODEL_LIMITS.items():
        if mid not in model_limits or not isinstance(model_limits[mid], dict):
            model_limits[mid] = dict(mdef)

    g = state.setdefault("global", {})
    g.setdefault("requestsThisMinute", 0)
    g.setdefault("requestsToday", 0)
    g.setdefault("tokensThisMinute", 0)
    g.setdefault("tokensToday", 0)
    g.setdefault("totalRequestsAllTime", 0)

    models_map = state.setdefault("models", {})

    if state.get("dayUtc") != day_str:
        state["dayUtc"] = day_str
        state["minuteSlot"] = min_slot
        g["requestsToday"] = 0
        g["tokensToday"] = 0
        g["requestsThisMinute"] = 0
        g["tokensThisMinute"] = 0
        for mrec in models_map.values():
            if isinstance(mrec, dict):
                mrec["requestsToday"] = 0
                mrec["requestsThisMinute"] = 0
                mrec["promptTokensToday"] = 0
                mrec["completionTokensToday"] = 0
                mrec["reasoningTokensToday"] = 0
                mrec["totalTokensToday"] = 0
        changed = True
    elif state.get("minuteSlot") != min_slot:
        state["minuteSlot"] = min_slot
        g["requestsThisMinute"] = 0
        g["tokensThisMinute"] = 0
        for mrec in models_map.values():
            if isinstance(mrec, dict):
                mrec["requestsThisMinute"] = 0
        changed = True

    return changed


def _load_usage_state() -> Dict[str, Any]:
    global _usage_memory_state, _usage_storage_backend, _last_mongo_connected, _last_mongo_error
    if _usage_memory_state is not None:
        _roll_usage_windows(_usage_memory_state)
        return _usage_memory_state

    coll = _get_mongo_usage_collection()
    if coll is not None:
        try:
            doc = coll.find_one({"_id": _MONGO_USAGE_DOC_ID})
            _last_mongo_connected = True
            _last_mongo_error = None
            if doc and isinstance(doc, dict) and isinstance(doc.get("state"), dict):
                loaded = doc["state"]
                _roll_usage_windows(loaded)
                _usage_memory_state = loaded
                _usage_storage_backend = "mongodb"
                return _usage_memory_state
            _usage_storage_backend = "mongodb"
        except Exception as exc:
            _last_mongo_connected = False
            _last_mongo_error = str(exc)[:180]

    path = _get_usage_store_path()
    if path.is_file():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("config"), dict):
                _roll_usage_windows(raw)
                _usage_memory_state = raw
                if _usage_storage_backend != "mongodb":
                    _usage_storage_backend = "file"
                return _usage_memory_state
        except Exception:
            pass

    _usage_memory_state = _build_default_usage_state()
    if check_mongo_connection():
        _usage_storage_backend = "mongodb"
    else:
        _usage_storage_backend = "file"
    return _usage_memory_state


_usage_persist_lock = threading.Lock()


def _persist_usage_state(state: Dict[str, Any]) -> str:
    global _usage_memory_state, _usage_storage_backend, _last_mongo_connected, _last_mongo_error
    _usage_memory_state = state
    saved_mongo = False
    with _usage_persist_lock:
        coll = _get_mongo_usage_collection()
        if coll is not None:
            try:
                coll.update_one(
                    {"_id": _MONGO_USAGE_DOC_ID},
                    {
                        "$set": {
                            "state": state,
                            "updated_at": datetime.now(timezone.utc).isoformat(),
                        }
                    },
                    upsert=True,
                )
                saved_mongo = True
                _last_mongo_connected = True
                _last_mongo_error = None
            except Exception as exc:
                _last_mongo_connected = False
                _last_mongo_error = str(exc)[:180]

        try:
            path = _get_usage_store_path()
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(state), encoding="utf-8")
        except OSError:
            pass

        _usage_storage_backend = "mongodb" if saved_mongo else "file"
        return _usage_storage_backend


def _persist_usage_state_background(state: Dict[str, Any]) -> None:
    global _usage_memory_state
    _usage_memory_state = state
    snapshot_copy = copy.deepcopy(state)
    if os.getenv("VERCEL"):
        # On Vercel serverless, flush before invocation freezes
        _persist_usage_state(snapshot_copy)
    else:
        # On Railway / persistent containers, flush in background thread for 0ms latency
        threading.Thread(
            target=_persist_usage_state,
            args=(snapshot_copy,),
            daemon=True,
        ).start()


def _ensure_model_entry(state: Dict[str, Any], model_id: str) -> Tuple[Dict[str, Any], Dict[str, int]]:
    mid = (model_id or "gemini-2.5-flash").strip() or "gemini-2.5-flash"
    cfg = state.setdefault("config", {})
    model_limits = cfg.setdefault("modelLimits", {})
    if mid not in model_limits or not isinstance(model_limits[mid], dict):
        model_limits[mid] = _default_limit_for_model(mid)
    rule = model_limits[mid]
    rpm_lim = max(0, int(rule.get("rpmLimit", 30)))
    rpd_lim = max(0, int(rule.get("rpdLimit", 500)))

    models_map = state.setdefault("models", {})
    entry = models_map.get(mid)
    if not isinstance(entry, dict):
        entry = {
            "modelId": mid,
            "requestsThisMinute": 0,
            "requestsToday": 0,
            "promptTokensToday": 0,
            "completionTokensToday": 0,
            "reasoningTokensToday": 0,
            "totalTokensToday": 0,
            "totalRequestsAllTime": 0,
            "lastUsedAt": None,
        }
        models_map[mid] = entry

    return entry, {"rpmLimit": rpm_lim, "rpdLimit": rpd_lim}


def _compute_window_timers() -> Tuple[int, int, str]:
    now_ts = time.time()
    now_dt = datetime.fromtimestamp(now_ts, tz=timezone.utc)
    day_str = now_dt.strftime("%Y-%m-%d")
    minute_reset = max(1, 60 - int(now_ts % 60))
    seconds_since_midnight = now_dt.hour * 3600 + now_dt.minute * 60 + now_dt.second
    day_reset = max(1, 86400 - seconds_since_midnight)
    return minute_reset, day_reset, day_str


def get_usage_snapshot(model_ids: Optional[List[str]] = None) -> Dict[str, Any]:
    state = _load_usage_state()
    known_ids = list(DEFAULT_MODEL_LIMITS.keys())
    if model_ids:
        for mid in model_ids:
            if mid and mid not in known_ids:
                known_ids.append(mid)
    for mid in list(state.get("models", {}).keys()):
        if mid not in known_ids:
            known_ids.append(mid)

    models_out: Dict[str, Any] = {}
    for mid in known_ids:
        entry, rule = _ensure_model_entry(state, mid)
        models_out[mid] = {
            "modelId": mid,
            "requestsThisMinute": int(entry.get("requestsThisMinute", 0)),
            "requestsToday": int(entry.get("requestsToday", 0)),
            "rpmLimit": rule["rpmLimit"],
            "rpdLimit": rule["rpdLimit"],
            "promptTokensToday": int(entry.get("promptTokensToday", 0)),
            "completionTokensToday": int(entry.get("completionTokensToday", 0)),
            "reasoningTokensToday": int(entry.get("reasoningTokensToday", 0)),
            "totalTokensToday": int(entry.get("totalTokensToday", 0)),
            "totalRequestsAllTime": int(entry.get("totalRequestsAllTime", 0)),
            "lastUsedAt": entry.get("lastUsedAt"),
        }

    min_reset, day_reset, day_str = _compute_window_timers()
    g = state.get("global", {})
    cfg = state.get("config", {})
    return {
        "config": {
            "enabled": bool(cfg.get("enabled", True)),
            "rpmLimit": int(cfg.get("rpmLimit", 60)),
            "rpdLimit": int(cfg.get("rpdLimit", 1500)),
            "tpmLimit": int(cfg.get("tpmLimit", 250000)),
            "tpdLimit": int(cfg.get("tpdLimit", 2000000)),
            "modelLimits": {
                mid: {
                    "rpmLimit": int(models_out[mid]["rpmLimit"]),
                    "rpdLimit": int(models_out[mid]["rpdLimit"]),
                }
                for mid in models_out
            },
        },
        "storageBackend": _usage_storage_backend if _usage_storage_backend in {"mongodb", "file"} else "file",
        "updatedAt": state.get("updatedAt"),
        "window": {
            "currentDayUtc": day_str,
            "minuteResetSeconds": min_reset,
            "dayResetSeconds": day_reset,
        },
        "global": {
            "requestsThisMinute": int(g.get("requestsThisMinute", 0)),
            "requestsToday": int(g.get("requestsToday", 0)),
            "tokensThisMinute": int(g.get("tokensThisMinute", 0)),
            "tokensToday": int(g.get("tokensToday", 0)),
            "totalRequestsAllTime": int(g.get("totalRequestsAllTime", 0)),
        },
        "models": models_out,
    }


def build_rate_limit_headers(model_id: str, retry_after: Optional[int] = None) -> Dict[str, str]:
    state = _load_usage_state()
    entry, rule = _ensure_model_entry(state, model_id)
    min_reset, day_reset, _ = _compute_window_timers()
    cfg = state.get("config", {})
    g = state.get("global", {})

    g_rpd = max(0, int(cfg.get("rpdLimit", 1500)))
    g_rpm = max(0, int(cfg.get("rpmLimit", 60)))
    g_tpd = max(0, int(cfg.get("tpdLimit", 2000000)))
    m_rpd = max(0, int(rule["rpdLimit"]))
    m_rpm = max(0, int(rule["rpmLimit"]))

    rem_g_day = max(0, g_rpd - int(g.get("requestsToday", 0))) if g_rpd > 0 else 999999
    rem_g_min = max(0, g_rpm - int(g.get("requestsThisMinute", 0))) if g_rpm > 0 else 999999
    rem_m_day = max(0, m_rpd - int(entry.get("requestsToday", 0))) if m_rpd > 0 else 999999
    rem_m_min = max(0, m_rpm - int(entry.get("requestsThisMinute", 0))) if m_rpm > 0 else 999999
    rem_tok = max(0, g_tpd - int(g.get("tokensToday", 0))) if g_tpd > 0 else 999999

    eff_limit_req = m_rpd if m_rpd > 0 else g_rpd
    eff_rem_req = min(rem_g_day, rem_m_day, rem_g_min, rem_m_min)

    headers: Dict[str, str] = {
        "X-RateLimit-Limit-Requests": str(eff_limit_req),
        "X-RateLimit-Remaining-Requests": str(max(0, eff_rem_req)),
        "X-RateLimit-Reset-Requests": f"{min_reset}s",
        "X-RateLimit-Limit-Tokens": str(g_tpd),
        "X-RateLimit-Remaining-Tokens": str(max(0, rem_tok)),
        "X-RateLimit-Reset-Tokens": f"{day_reset}s",
        "X-RateLimit-Model": model_id,
        "X-RateLimit-Model-Limit-Day": str(m_rpd),
        "X-RateLimit-Model-Remaining-Day": str(max(0, rem_m_day)),
        "X-RateLimit-Model-Limit-RPM": str(m_rpm),
        "X-RateLimit-Model-Remaining-RPM": str(max(0, rem_m_min)),
    }
    if retry_after is not None and retry_after > 0:
        headers["Retry-After"] = str(retry_after)
    return headers


def check_and_reserve_usage(
    model_id: str, estimated_prompt_tokens: int = 0
) -> Tuple[bool, Optional[Dict[str, Any]], Dict[str, str]]:
    state = _load_usage_state()
    entry, rule = _ensure_model_entry(state, model_id)
    cfg = state.get("config", {})
    g = state.get("global", {})
    min_reset, day_reset, _ = _compute_window_timers()

    if not cfg.get("enabled", True):
        return True, None, build_rate_limit_headers(model_id)

    g_rpm = int(cfg.get("rpmLimit", 60))
    g_rpd = int(cfg.get("rpdLimit", 1500))
    g_tpm = int(cfg.get("tpmLimit", 250000))
    g_tpd = int(cfg.get("tpdLimit", 2000000))
    m_rpm = int(rule["rpmLimit"])
    m_rpd = int(rule["rpdLimit"])

    if g_rpm > 0 and int(g.get("requestsThisMinute", 0)) >= g_rpm:
        msg = f"Gateway RPM rate limit exceeded ({g_rpm} requests/min). Retry in {min_reset}s."
        return False, {"message": msg, "retryAfter": min_reset, "scope": "gateway_rpm"}, build_rate_limit_headers(model_id, min_reset)

    if g_rpd > 0 and int(g.get("requestsToday", 0)) >= g_rpd:
        msg = f"Gateway daily request quota exceeded ({g_rpd} requests/day). Resets in {day_reset}s."
        return False, {"message": msg, "retryAfter": day_reset, "scope": "gateway_rpd"}, build_rate_limit_headers(model_id, day_reset)

    if m_rpm > 0 and int(entry.get("requestsThisMinute", 0)) >= m_rpm:
        msg = f"Model '{model_id}' RPM limit exceeded ({m_rpm} requests/min). Retry in {min_reset}s."
        return False, {"message": msg, "retryAfter": min_reset, "scope": "model_rpm"}, build_rate_limit_headers(model_id, min_reset)

    if m_rpd > 0 and int(entry.get("requestsToday", 0)) >= m_rpd:
        msg = f"Model '{model_id}' daily quota exceeded ({m_rpd} requests/day). Resets in {day_reset}s."
        return False, {"message": msg, "retryAfter": day_reset, "scope": "model_rpd"}, build_rate_limit_headers(model_id, day_reset)

    if g_tpm > 0 and int(g.get("tokensThisMinute", 0)) + estimated_prompt_tokens > g_tpm:
        msg = f"Gateway TPM token limit exceeded ({g_tpm} tokens/min). Retry in {min_reset}s."
        return False, {"message": msg, "retryAfter": min_reset, "scope": "gateway_tpm"}, build_rate_limit_headers(model_id, min_reset)

    if g_tpd > 0 and int(g.get("tokensToday", 0)) + estimated_prompt_tokens > g_tpd:
        msg = f"Gateway daily token quota exceeded ({g_tpd} tokens/day). Resets in {day_reset}s."
        return False, {"message": msg, "retryAfter": day_reset, "scope": "gateway_tpd"}, build_rate_limit_headers(model_id, day_reset)

    return True, None, build_rate_limit_headers(model_id)


def record_completed_usage(
    model_id: str,
    prompt_tokens: int,
    completion_tokens: int,
    reasoning_tokens: int = 0,
) -> Dict[str, str]:
    state = _load_usage_state()
    entry, _ = _ensure_model_entry(state, model_id)
    g = state.setdefault("global", {})

    p_tok = max(0, int(prompt_tokens))
    c_tok = max(0, int(completion_tokens))
    r_tok = max(0, int(reasoning_tokens))
    total_tok = p_tok + c_tok + r_tok
    now_iso = datetime.now(timezone.utc).isoformat()

    g["requestsThisMinute"] = int(g.get("requestsThisMinute", 0)) + 1
    g["requestsToday"] = int(g.get("requestsToday", 0)) + 1
    g["tokensThisMinute"] = int(g.get("tokensThisMinute", 0)) + total_tok
    g["tokensToday"] = int(g.get("tokensToday", 0)) + total_tok
    g["totalRequestsAllTime"] = int(g.get("totalRequestsAllTime", 0)) + 1

    entry["requestsThisMinute"] = int(entry.get("requestsThisMinute", 0)) + 1
    entry["requestsToday"] = int(entry.get("requestsToday", 0)) + 1
    entry["promptTokensToday"] = int(entry.get("promptTokensToday", 0)) + p_tok
    entry["completionTokensToday"] = int(entry.get("completionTokensToday", 0)) + c_tok
    entry["reasoningTokensToday"] = int(entry.get("reasoningTokensToday", 0)) + r_tok
    entry["totalTokensToday"] = int(entry.get("totalTokensToday", 0)) + total_tok
    entry["totalRequestsAllTime"] = int(entry.get("totalRequestsAllTime", 0)) + 1
    entry["lastUsedAt"] = now_iso

    _persist_usage_state(state)
    return build_rate_limit_headers(model_id)


def update_usage_config(payload: Dict[str, Any]) -> Dict[str, Any]:
    state = _load_usage_state()
    cfg = state.setdefault("config", {})
    if "enabled" in payload and payload["enabled"] is not None:
        cfg["enabled"] = bool(payload["enabled"])
    for key in ("rpmLimit", "rpdLimit", "tpmLimit", "tpdLimit"):
        if key in payload and payload[key] is not None:
            try:
                cfg[key] = max(0, int(payload[key]))
            except (ValueError, TypeError):
                pass

    raw_model_limits = payload.get("modelLimits")
    if isinstance(raw_model_limits, dict):
        model_limits = cfg.setdefault("modelLimits", {})
        for mid, mrule in raw_model_limits.items():
            if isinstance(mrule, dict):
                cur = model_limits.get(mid) or _default_limit_for_model(mid)
                try:
                    rpm_val = max(0, int(mrule.get("rpmLimit", cur["rpmLimit"])))
                except (ValueError, TypeError):
                    rpm_val = cur["rpmLimit"]
                try:
                    rpd_val = max(0, int(mrule.get("rpdLimit", cur["rpdLimit"])))
                except (ValueError, TypeError):
                    rpd_val = cur["rpdLimit"]
                model_limits[str(mid).strip()] = {"rpmLimit": rpm_val, "rpdLimit": rpd_val}

    state["updatedAt"] = datetime.now(timezone.utc).isoformat()
    _persist_usage_state(state)
    return get_usage_snapshot()


def reset_usage_counters() -> Dict[str, Any]:
    state = _load_usage_state()
    g = state.setdefault("global", {})
    g["requestsThisMinute"] = 0
    g["requestsToday"] = 0
    g["tokensThisMinute"] = 0
    g["tokensToday"] = 0

    for entry in state.get("models", {}).values():
        if isinstance(entry, dict):
            entry["requestsThisMinute"] = 0
            entry["requestsToday"] = 0
            entry["promptTokensToday"] = 0
            entry["completionTokensToday"] = 0
            entry["reasoningTokensToday"] = 0
            entry["totalTokensToday"] = 0

    state["updatedAt"] = datetime.now(timezone.utc).isoformat()
    _persist_usage_state(state)
    return get_usage_snapshot()
