import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional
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

# In-memory cache of runtime cookies saved via Cookie Admin
_memory_store: Optional[Dict[str, Any]] = None
_memory_backend: str = "none"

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
    for key in ("MONGODB_URI", "MONGO_URI", "MONGODB_URL"):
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


def _get_mongo_collection() -> Optional[Any]:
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
        coll = _mongo_client[db_name][_MONGO_COLLECTION]
        return coll
    except Exception as exc:
        _last_mongo_connected = False
        _last_mongo_error = str(exc)[:180]
        logger.warning("MongoDB client initialization failed: %s", _last_mongo_error)
        return None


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
                if cols[5] and cols[6]:
                    cookies[cols[5]] = cols[6]
                    continue
            if len(cols) >= 2 and "=" not in cols[0]:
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


def get_active_cookies() -> Optional[Dict[str, Any]]:
    global _memory_store, _memory_backend
    if _memory_store is None:
        mongo_record = _load_from_mongo()
        if mongo_record is not None:
            _memory_store = mongo_record
            _memory_backend = "mongodb"
        else:
            disk_record = _load_from_disk()
            if disk_record is not None:
                _memory_store = disk_record
                _memory_backend = "file"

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
