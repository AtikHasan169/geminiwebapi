"""e-Passport NID check logic for the Gemini web API gateway.

Port of the live-verified standalone checker
(~/workspace/epassport-nid-check/epassport_nid_check.py) into this
FastAPI app. The e-Passport portal (www.epassport.gov.bd) verifies an
NID against a draft registration: save the holder name + date of birth
in a fresh draft, then GET the draft's /nid endpoint, which answers
checkStatus PASSED plus the holder/father/mother names. The saved
holder name need not match the NID, so it is hardcoded here and never
asked for.

Auth is a Bearer access token (~15 min) traded from a refresh token
at POST /auth/v1/oauth/token; there is no cookie session. Token state
lives in MongoDB (collection "epassport_session", _id
"active_session") in a format shared byte-for-byte with the Node
gateway project, so both projects can share one session document:

  * Plain:     {_id, state: {refresh_token, access_token,
               access_expires_at}, updated_at}
  * Encrypted (EPASSPORT_STATE_SECRET set):
               {_id, blob: "<base64(iv12|tag16|ciphertext)>",
               updated_at}
               AES-256-GCM, key = SHA-256(secret utf8), plaintext =
               JSON of the state object.

updated_at and access_expires_at are epoch seconds (float). The
Mongo URI/DB resolution reuses api.cookie_store's helpers so both
gateway projects land in the same DB.

Admin-panel configuration lives in the same collection under _id
"config", in the same shared plain/encrypted shapes (plain:
{_id, config: {refresh_token, phone, check_key}, updated_at};
encrypted: {_id, blob, updated_at} with the config object as the
plaintext). Per check the config is read fresh: a non-empty panel
field wins, otherwise the EPASSPORT_REFRESH_TOKEN / EPASSPORT_PHONE /
EPASSPORT_CHECK_KEY env value is the fallback. The effective refresh
token is only the seed, used when Mongo has no usable refresh token
(or the stored one stops working); the rotated token is persisted to
Mongo before the new access token is used. Saving or clearing the
panel refresh token deletes the token-state document so the new
chain takes over.

Checks are serialized with a threading.Lock around the whole sync
core: the flow deletes ALL existing drafts first, so two concurrent
checks would delete each other's draft. Never logs NID, DOB, tokens
or the phone number.
"""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date
from typing import Any, Dict, Optional, Tuple

try:
    from api import cookie_store
except ImportError:  # type: ignore[no-redef]
    import cookie_store  # type: ignore[no-redef]

BASE = "https://www.epassport.gov.bd"
API = BASE + "/api/v1"
# Public OAuth client credential shipped in the portal's own JS bundle
# (same value the reference checker embeds).
CLIENT = "b3JwLWNsaWVudDpvcnAtU2VjcmV0LTIwMTkh"
HOLDER_NAME = "Siam Ahmed"
PERSONAL = {
    "gender": "male",
    "profession": "student",
    "religion": "islam",
    "place_of_birth": "Kushtia",
}
USER_AGENT = (
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36"
)
UPSTREAM_TIMEOUT_S = 30
_MONGO_COLLECTION = "epassport_session"
_MONGO_DOC_ID = "active_session"
_MONGO_CONFIG_ID = "config"
_CONFIG_FIELDS = ("refresh_token", "phone", "check_key")

_LOCK = threading.Lock()


class _NotConfigured(Exception):
    """Missing/invalid server configuration -> 500 not_configured."""


class _UpstreamError(Exception):
    """Portal or Mongo failure -> 502 upstream_error."""


def _env(name: str) -> str:
    val = (os.environ.get(name) or "").strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in {'"', "'"}:
        val = val[1:-1].strip()
    return val


def _error(status: int, message: str, code: str) -> Tuple[int, Dict[str, Any]]:
    return (status, {"ok": False, "error": message, "code": code})


# ---------------------------------------------------------------------------
# Upstream calls (module-level so tests can monkeypatch them)
# ---------------------------------------------------------------------------


def _exchange(refresh_token: str) -> Tuple[str, str, int, int]:
    """Trade a refresh token -> (access, new_refresh, expires_in, status)."""
    data = urllib.parse.urlencode(
        {"refresh_token": refresh_token, "grant_type": "refresh_token"}
    ).encode()
    req = urllib.request.Request(BASE + "/auth/v1/oauth/token", data=data, method="POST")
    req.add_header("Authorization", "Basic " + CLIENT)
    req.add_header("Content-Type", "application/x-www-form-urlencoded")
    req.add_header("Accept", "application/json, text/plain, */*")
    req.add_header("Origin", BASE)
    req.add_header("Referer", BASE + "/applications")
    req.add_header("User-Agent", USER_AGENT)
    try:
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT_S) as resp:
            status = resp.status
            body = json.loads(resp.read().decode("utf-8", "ignore"))
    except urllib.error.HTTPError as error:
        return "", "", 0, error.code
    except Exception:
        return "", "", 0, 0
    if not isinstance(body, dict):
        return "", "", 0, status
    try:
        expires_in = int(body.get("expires_in") or 899)
    except (TypeError, ValueError):
        expires_in = 899
    return (
        (body.get("access_token") or "").strip(),
        (body.get("refresh_token") or "").strip(),
        expires_in,
        status,
    )


def _call(method: str, url: str, token: str, payload: Any = None) -> Tuple[int, Any]:
    """One portal API call -> (status, parsed JSON body or {})."""
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + token)
    req.add_header("Accept", "application/json, text/plain, */*")
    req.add_header("Origin", BASE)
    req.add_header("Referer", BASE + "/applications")
    req.add_header("User-Agent", USER_AGENT)
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=UPSTREAM_TIMEOUT_S) as resp:
            status, raw = resp.status, resp.read().decode("utf-8", "ignore")
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read().decode("utf-8", "ignore")
    except Exception:
        return 0, {}
    try:
        return status, json.loads(raw) if raw.strip() else {}
    except ValueError:
        return status, {}


def _common_id(token: str, path: str, text: str):
    """Match a /common-data list item by text -> (item | None, value).

    Exact text match first, then substring, over the fields the portal
    uses across lists (data/value/name/country/countryName/countryAbbr).
    Item id is identifier-or-id; abbr is countryAbbr ("" when absent).
    """
    status, body = _call("GET", API + path, token)
    if not 200 <= status < 300 or not isinstance(body, dict):
        return None, ""
    needle = text.strip().lower()
    items = []
    for item in body.get("content") or []:
        if isinstance(item, dict):
            texts = [
                str(item.get(key) or "")
                for key in ("data", "value", "name", "country", "countryName", "countryAbbr")
            ]
            items.append(
                {
                    "id": item.get("identifier") or item.get("id"),
                    "value": texts[0] or texts[3],
                    "abbr": item.get("countryAbbr") or "",
                    "texts": [value.strip().lower() for value in texts if value],
                }
            )
    for item in items:
        if needle in item["texts"]:
            return item, item["value"]
    for item in items:
        if needle and any(needle in value for value in item["texts"]):
            return item, item["value"]
    return None, ""


# ---------------------------------------------------------------------------
# Token state in MongoDB (shared format with the Node gateway project)
# ---------------------------------------------------------------------------


def _get_collection():
    db = cookie_store._get_mongo_db()
    if db is None:
        raise _UpstreamError("token store unreachable")
    return db[_MONGO_COLLECTION]


def _normalize_state(state: Any) -> Dict[str, Any]:
    if not isinstance(state, dict):
        return {}
    try:
        expires_at = float(state.get("access_expires_at") or 0)
    except (TypeError, ValueError):
        expires_at = 0.0
    return {
        "refresh_token": str(state.get("refresh_token") or "").strip(),
        "access_token": str(state.get("access_token") or "").strip(),
        "access_expires_at": expires_at,
    }


def _encrypt_json(obj: Dict[str, Any], secret: str) -> str:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        raise _NotConfigured("cryptography package is not installed")
    key = hashlib.sha256(secret.encode("utf-8")).digest()
    iv = os.urandom(12)
    sealed = AESGCM(key).encrypt(iv, json.dumps(obj).encode("utf-8"), None)
    ciphertext, tag = sealed[:-16], sealed[-16:]
    return base64.b64encode(iv + tag + ciphertext).decode("ascii")


def _decrypt_json(blob: str, secret: str, error_message: str) -> Any:
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    except ImportError:
        raise _NotConfigured("cryptography package is not installed")
    try:
        raw = base64.b64decode(blob, validate=True)
        iv, tag, ciphertext = raw[:12], raw[12:28], raw[28:]
        if len(iv) != 12 or len(tag) != 16 or not ciphertext:
            raise ValueError("bad blob")
        plaintext = AESGCM(hashlib.sha256(secret.encode("utf-8")).digest()).decrypt(
            iv, ciphertext + tag, None
        )
        return json.loads(plaintext.decode("utf-8"))
    except _NotConfigured:
        raise
    except Exception:
        # Wrong secret or corrupted blob: a configuration problem, and
        # the error must not echo any token material.
        raise _NotConfigured(error_message)


def _encrypt_state(state: Dict[str, Any], secret: str) -> str:
    return _encrypt_json(state, secret)


def _decrypt_state(blob: str, secret: str) -> Dict[str, Any]:
    return _normalize_state(
        _decrypt_json(blob, secret, "stored e-Passport session cannot be decrypted")
    )


def _normalize_config(config: Any) -> Dict[str, str]:
    if not isinstance(config, dict):
        return {field: "" for field in _CONFIG_FIELDS}
    return {
        field: str(config.get(field) or "").strip() for field in _CONFIG_FIELDS
    }


def _decrypt_config(blob: str, secret: str) -> Dict[str, str]:
    return _normalize_config(
        _decrypt_json(blob, secret, "stored e-Passport config cannot be decrypted")
    )


def _doc_updated_at(doc: Any) -> Optional[float]:
    if not isinstance(doc, dict):
        return None
    try:
        value = float(doc.get("updated_at"))
    except (TypeError, ValueError):
        return None
    return value


def _find_doc(coll: Any, doc_id: str) -> Optional[Dict[str, Any]]:
    try:
        doc = coll.find_one({"_id": doc_id})
    except Exception:
        raise _UpstreamError("token store unreachable")
    return doc if isinstance(doc, dict) else None


def _decode_state_doc(doc: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """State dict from a stored document ({} if none).

    Raises _NotConfigured for an encrypted blob without/with a wrong
    secret. A plain state document is readable regardless of the
    secret (the next save encrypts).
    """
    if not isinstance(doc, dict):
        return {}
    blob = doc.get("blob")
    if isinstance(blob, str) and blob.strip():
        secret = _env("EPASSPORT_STATE_SECRET")
        if not secret:
            raise _NotConfigured(
                "e-Passport check not configured (EPASSPORT_STATE_SECRET)"
            )
        return _decrypt_state(blob.strip(), secret)
    return _normalize_state(doc.get("state"))


def _decode_config_doc(doc: Optional[Dict[str, Any]]) -> Dict[str, str]:
    """Panel config from a stored document (all-empty if none).

    Same blob rules as the state document.
    """
    if not isinstance(doc, dict):
        return _normalize_config(None)
    blob = doc.get("blob")
    if isinstance(blob, str) and blob.strip():
        secret = _env("EPASSPORT_STATE_SECRET")
        if not secret:
            raise _NotConfigured(
                "e-Passport check not configured (EPASSPORT_STATE_SECRET)"
            )
        return _decrypt_config(blob.strip(), secret)
    return _normalize_config(doc.get("config"))


def _load_state() -> Dict[str, Any]:
    """Read the token state from Mongo -> normalized state dict ({} if none)."""
    return _decode_state_doc(_find_doc(_get_collection(), _MONGO_DOC_ID))


def _load_panel_config() -> Tuple[Dict[str, str], Optional[float]]:
    """Read the panel config from Mongo -> (config, updated_at | None)."""
    doc = _find_doc(_get_collection(), _MONGO_CONFIG_ID)
    return _decode_config_doc(doc), _doc_updated_at(doc)


def _save_doc(doc_id: str, plain_field: str, obj: Dict[str, Any]) -> None:
    """Replace a whole document (no leftover plain/blob field)."""
    secret = _env("EPASSPORT_STATE_SECRET")
    doc: Dict[str, Any] = {"_id": doc_id, "updated_at": time.time()}
    if secret:
        doc["blob"] = _encrypt_json(obj, secret)
    else:
        doc[plain_field] = obj
    coll = _get_collection()
    try:
        coll.replace_one({"_id": doc_id}, doc, upsert=True)
    except Exception:
        raise _UpstreamError("token store unreachable")


def _save_state(state: Dict[str, Any]) -> None:
    _save_doc(_MONGO_DOC_ID, "state", state)


def _save_config(config: Dict[str, str]) -> None:
    _save_doc(_MONGO_CONFIG_ID, "config", _normalize_config(config))


def _delete_doc(doc_id: str) -> None:
    coll = _get_collection()
    try:
        coll.delete_one({"_id": doc_id})
    except Exception:
        raise _UpstreamError("token store unreachable")


def _env_config() -> Dict[str, str]:
    return {
        "refresh_token": _env("EPASSPORT_REFRESH_TOKEN"),
        "phone": _env("EPASSPORT_PHONE"),
        "check_key": _env("EPASSPORT_CHECK_KEY"),
    }


def _effective_config(panel_config: Any) -> Dict[str, Any]:
    """Panel value wins per field, env is the fallback.

    Returns the three effective values plus a *_source of
    "panel" / "env" / None per field.
    """
    panel = _normalize_config(panel_config)
    env = _env_config()
    effective: Dict[str, Any] = {}
    for field in _CONFIG_FIELDS:
        if panel[field]:
            effective[field] = panel[field]
            effective[field + "_source"] = "panel"
        elif env[field]:
            effective[field] = env[field]
            effective[field + "_source"] = "env"
        else:
            effective[field] = ""
            effective[field + "_source"] = None
    return effective


def _load_effective_config() -> Dict[str, Any]:
    """Effective config read fresh (panel over env).

    With no Mongo URI this is env-only. With a URI, a config load
    failure propagates (_UpstreamError / _NotConfigured) so the check
    never silently bypasses a panel check key it could not read.
    """
    if not cookie_store.get_mongo_uri():
        return _effective_config(None)
    panel_config, _updated_at = _load_panel_config()
    return _effective_config(panel_config)


def _fresh_access_token(
    state: Dict[str, Any], seed: Optional[str] = None
) -> str:
    """Reuse a still-valid access token, else refresh + persist rotation.

    The rotated refresh token is saved to Mongo BEFORE the new access
    token is used. The state refresh token is the first candidate; if
    it fails and the effective seed (panel over env) exists and
    differs, retry once with the seed.
    """
    access_token = state.get("access_token") or ""
    try:
        expires_at = float(state.get("access_expires_at") or 0)
    except (TypeError, ValueError):
        expires_at = 0.0
    if access_token and time.time() < expires_at - 60:
        return access_token

    stored_refresh = state.get("refresh_token") or ""
    if seed is None:
        seed = _env("EPASSPORT_REFRESH_TOKEN")
    candidate = stored_refresh or seed
    if not candidate:
        raise _NotConfigured(
            "e-Passport check not configured (refresh token)"
        )
    access_token, new_refresh, expires_in, _status = _exchange(candidate)
    if not access_token and seed and seed != candidate:
        candidate = seed
        access_token, new_refresh, expires_in, _status = _exchange(candidate)
    if not access_token:
        raise _UpstreamError("e-Passport token refresh failed")
    _save_state(
        {
            "refresh_token": new_refresh or candidate,
            "access_token": access_token,
            "access_expires_at": time.time() + expires_in,
        }
    )
    return access_token


# ---------------------------------------------------------------------------
# Input validation / normalization
# ---------------------------------------------------------------------------


def _normalize_phone(phone: str) -> str:
    digits = re.sub(r"\D", "", phone or "")
    if digits.startswith("00880"):
        digits = digits[2:]
    elif digits.startswith("01"):
        digits = "880" + digits[1:]
    elif digits.startswith("1"):
        digits = "880" + digits
    return digits


def _parse_dob(body: Dict[str, Any]) -> Optional[str]:
    """{dob} or {day, month, year} -> ISO YYYY-MM-DD, or None if invalid."""
    raw = body.get("dob")
    if raw is not None and str(raw).strip() != "":
        text = str(raw).strip()
        match = re.match(r"^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$", text)
        if match:
            day, month, year = (int(part) for part in match.groups())
        else:
            match = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})$", text)
            if not match:
                return None
            year, month, day = (int(part) for part in match.groups())
    elif any(body.get(field) not in (None, "") for field in ("day", "month", "year")):
        try:
            day = int(str(body.get("day")).strip())
            month = int(str(body.get("month")).strip())
            year = int(str(body.get("year")).strip())
        except (TypeError, ValueError):
            return None
    else:
        return None
    try:
        return date(year, month, day).isoformat()
    except ValueError:
        return None


def _validate_body(body: Any):
    """-> (nid, dob_iso) or an error (status, payload) tuple."""
    if not isinstance(body, dict):
        return _error(400, "invalid JSON body", "bad_request")
    nid = re.sub(r"\s+", "", str(body.get("nid") or ""))
    if len(nid) not in (10, 13, 17) or not nid.isdigit():
        return _error(400, "nid must be 10, 13 or 17 digits", "bad_request")
    dob_iso = _parse_dob(body)
    if dob_iso is None:
        return _error(
            400,
            "dob must be a real date (DD/MM/YYYY, DD-MM-YYYY or YYYY-MM-DD)",
            "bad_request",
        )
    return nid, dob_iso


# ---------------------------------------------------------------------------
# Check flow (exactly the reference sequence)
# ---------------------------------------------------------------------------


def _list_draft_ids(token: str):
    """All existing draft ids, grouped or dict list shape -> list | None."""
    status, body = _call("GET", API + "/registrations", token)
    if not 200 <= status < 300 or not isinstance(body, dict):
        return None
    drafts = []
    content = body.get("content")
    if isinstance(content, dict):
        drafts = content.get("registrations") or []
    elif isinstance(content, list):
        for group in content:
            if isinstance(group, dict) and isinstance(group.get("registrations"), list):
                drafts.extend(group["registrations"])
            elif isinstance(group, dict) and group.get("id") is not None:
                drafts.append(group)
    else:
        return None
    return [
        draft["id"]
        for draft in drafts
        if isinstance(draft, dict) and draft.get("id") is not None
    ]


def _run_check(token: str, nid: str, dob_iso: str, phone: str) -> Tuple[int, Dict[str, Any]]:
    draft_ids = _list_draft_ids(token)
    if draft_ids is None:
        return _error(502, "e-Passport portal error (list drafts)", "upstream_error")
    for draft_id in draft_ids:
        status, _body = _call("DELETE", API + "/registrations/" + str(draft_id), token)
        if not 200 <= status < 300:
            return _error(
                502, "e-Passport portal error (delete old draft)", "upstream_error"
            )

    status, body = _call(
        "POST", API + "/registrations", token, {"registrationType": "NEW_PASSPORT"}
    )
    draft_id = None
    if isinstance(body, dict) and isinstance(body.get("content"), dict):
        draft_id = body["content"].get("id")
    if not 200 <= status < 300 or draft_id is None:
        return _error(502, "e-Passport portal error (create draft)", "upstream_error")

    try:
        words = HOLDER_NAME.split()
        payload: Dict[str, Any] = {
            "applyForMyself": True,
            "fullName": HOLDER_NAME,
            "givenName": " ".join(words[:-1]),
            "surname": words[-1],
            "dob": dob_iso,
            "placeOfBirth": PERSONAL["place_of_birth"],
        }
        gender, _ = _common_id(token, "/common-data/genders", PERSONAL["gender"])
        if gender:
            payload["gender"] = gender["id"]
            payload["genderId"] = gender["id"]
        for field, path, text in [
            ("profession", "/common-data/professions", PERSONAL["profession"]),
            ("religion", "/common-data/religions", PERSONAL["religion"]),
            ("citizenshipType", "/common-data/citizenship-types", "birth"),
            ("nationality", "/common-data/nationalities", "bangladesh"),
            ("district", "/common-data/districts", PERSONAL["place_of_birth"]),
        ]:
            item, _ = _common_id(token, path, text)
            if item and item["id"] is not None:
                payload[field] = {"id": item["id"]}
        country, _ = _common_id(
            token, "/common-data/countries/phone-codes/new", "bangladesh"
        )
        if country:
            payload["country"] = {"id": country["abbr"]}
            payload["phoneCode"] = country["id"]
            payload["phoneNumber"] = _normalize_phone(phone)

        status, _body = _call(
            "PUT",
            API + "/registrations/%s/personal-information" % draft_id,
            token,
            payload,
        )
        if not 200 <= status < 300:
            return _error(
                502, "e-Passport portal error (save personal info)", "upstream_error"
            )

        status, body = _call(
            "GET", API + "/registrations/%s/nid?NID=%s" % (draft_id, nid), token
        )
        content = body.get("content") if isinstance(body, dict) else None
        if not isinstance(content, dict) or "checkStatus" not in content:
            return _error(502, "e-Passport portal error (NID check)", "upstream_error")
        result = {
            "status": content.get("checkStatus"),
            "fullName": content.get("fullName"),
            "fatherFullName": content.get("fatherFullName"),
            "motherFullName": content.get("motherFullName"),
            "dateOfBirth": content.get("dateOfBirth"),
            "placeOfBirth": content.get("placeOfBirth"),
        }
        return (200, {"ok": content.get("checkStatus") == "PASSED", "result": result})
    finally:
        # Always remove the check draft once created, even on
        # save/check failure; a delete failure must not mask the result.
        try:
            _call("DELETE", API + "/registrations/" + str(draft_id), token)
        except Exception:
            pass


def _check_sync(body: Any, check_key: Optional[str]) -> Tuple[int, Dict[str, Any]]:
    with _LOCK:
        mongo_configured = bool(cookie_store.get_mongo_uri())
        # Effective config first, read fresh: panel field wins, env is
        # the fallback. When Mongo is configured but the config cannot
        # be read, fail before the check (502 unreachable / 500
        # undecryptable) instead of silently bypassing a panel check
        # key. With no Mongo URI the config is env-only, as before.
        try:
            effective = _load_effective_config()
        except _NotConfigured as exc:
            return _error(500, str(exc), "not_configured")
        except _UpstreamError as exc:
            return _error(502, str(exc), "upstream_error")

        # Gate first, then validation, then configuration.
        gate = effective["check_key"]
        if gate and not hmac.compare_digest(str(check_key or ""), gate):
            return _error(401, "unauthorized", "unauthorized")

        validated = _validate_body(body)
        if len(validated) == 2 and isinstance(validated[0], int):
            return validated  # type: ignore[return-value]
        nid, dob_iso = validated  # type: ignore[misc]

        if not mongo_configured:
            return _error(
                500,
                "e-Passport check not configured (MONGODB_URI)",
                "not_configured",
            )
        phone = effective["phone"]
        if not phone or not _normalize_phone(phone):
            return _error(
                500,
                "e-Passport check not configured (phone)",
                "not_configured",
            )

        try:
            state = _load_state()
            token = _fresh_access_token(state, effective["refresh_token"])
        except _NotConfigured as exc:
            return _error(500, str(exc), "not_configured")
        except _UpstreamError as exc:
            return _error(502, str(exc), "upstream_error")

        return _run_check(token, nid, dob_iso, phone)


# ---------------------------------------------------------------------------
# Admin-panel configuration (status / save / reset)
# ---------------------------------------------------------------------------

_MONGO_REQUIRED_MESSAGE = (
    "e-Passport admin config not configured: MONGODB_URI must be set "
    "in Railway (same value in both gateway projects)"
)


def _admin_status() -> Dict[str, Any]:
    """Status dict for the admin panel; never contains secret values.

    Read-only and lock-free (document replaces are atomic); save and
    reset below hold _LOCK and reuse this for their reply. Mongo
    unreachable or an undecryptable blob is reported in the dict, not
    raised, so the panel can show it.
    """
    mongo_configured = bool(cookie_store.get_mongo_uri())
    panel_config = _normalize_config(None)
    config_updated_at: Optional[float] = None
    token_state_present = False
    token_state_updated_at: Optional[float] = None
    access_expires_at: Optional[float] = None
    state_has_refresh = False
    mongo_reachable: Optional[bool] = None
    error: Optional[str] = None

    if mongo_configured:
        try:
            coll = _get_collection()
            config_doc = _find_doc(coll, _MONGO_CONFIG_ID)
            state_doc = _find_doc(coll, _MONGO_DOC_ID)
            mongo_reachable = True
        except _UpstreamError:
            mongo_reachable = False
            config_doc = state_doc = None
        if mongo_reachable:
            config_updated_at = _doc_updated_at(config_doc)
            token_state_present = state_doc is not None
            token_state_updated_at = _doc_updated_at(state_doc)
            try:
                panel_config = _decode_config_doc(config_doc)
            except _NotConfigured as exc:
                error = str(exc)
            try:
                state = _decode_state_doc(state_doc)
                state_has_refresh = bool(state.get("refresh_token"))
                expires = float(state.get("access_expires_at") or 0)
                access_expires_at = expires if expires > 0 else None
            except _NotConfigured as exc:
                if error is None:
                    error = str(exc)

    effective = _effective_config(panel_config)
    refresh_source = effective["refresh_token_source"]
    if refresh_source is None and state_has_refresh:
        refresh_source = "state"
    has_refresh_token = bool(effective["refresh_token"]) or state_has_refresh
    phone = effective["phone"]
    configured = bool(
        mongo_configured
        and mongo_reachable
        and error is None
        and has_refresh_token
        and _normalize_phone(phone).startswith("880")
    )
    status: Dict[str, Any] = {
        "ok": True,
        "configured": configured,
        "mongo_configured": mongo_configured,
        "mongo_reachable": mongo_reachable,
        "encryption_on": bool(_env("EPASSPORT_STATE_SECRET")),
        "has_refresh_token": has_refresh_token,
        "refresh_token_source": refresh_source,
        "phone": phone,
        "phone_source": effective["phone_source"],
        "has_check_key": bool(effective["check_key"]),
        "check_key_source": effective["check_key_source"],
        "token_state_present": token_state_present,
        "token_state_updated_at": token_state_updated_at,
        "access_expires_at": access_expires_at,
        "config_updated_at": config_updated_at,
    }
    if error is not None:
        status["error"] = error
    return status


def admin_status() -> Dict[str, Any]:
    """GET /api/admin/epassport logic; returns the status dict."""
    return _admin_status()


def _validate_admin_field(field: str, value: str) -> Optional[str]:
    """Validation error message for a non-empty field value, or None."""
    if field == "refresh_token":
        if len(value) < 8 or re.search(r"\s", value):
            return "refresh_token must be at least 8 characters with no whitespace"
    elif field == "phone":
        digits = re.sub(r"\D", "", value)
        if (
            not re.fullmatch(r"\+?[\d\s-]+", value)
            or not 10 <= len(digits) <= 15
            or not _normalize_phone(value).startswith("880")
        ):
            return "phone must be a Bangladeshi mobile number (01... or 8801...)"
    elif field == "check_key":
        if len(value) > 200:
            return "check_key must be at most 200 characters"
    return None


def admin_save(body: Any) -> Tuple[int, Dict[str, Any]]:
    """POST /api/admin/epassport logic; returns (status, payload).

    Omitted field = unchanged, empty string/null = clear, non-empty =
    set. Saving or clearing refresh_token deletes the token-state
    document so the new chain takes over.
    """
    with _LOCK:
        if not cookie_store.get_mongo_uri():
            return _error(500, _MONGO_REQUIRED_MESSAGE, "not_configured")
        if not isinstance(body, dict):
            return _error(400, "invalid JSON body", "bad_request")

        updates: Dict[str, str] = {}
        for field in _CONFIG_FIELDS:
            if field not in body:
                continue
            raw = body[field]
            if raw is None:
                updates[field] = ""
                continue
            if not isinstance(raw, str):
                return _error(400, field + " must be a string", "bad_request")
            value = raw.strip()
            if not value:
                updates[field] = ""
                continue
            problem = _validate_admin_field(field, value)
            if problem:
                return _error(400, problem, "bad_request")
            updates[field] = value

        try:
            panel_config, _updated_at = _load_panel_config()
            panel_config.update(updates)
            _save_config(panel_config)
            if "refresh_token" in updates:
                _delete_doc(_MONGO_DOC_ID)
        except _NotConfigured as exc:
            return _error(500, str(exc), "not_configured")
        except _UpstreamError as exc:
            return _error(502, str(exc), "upstream_error")
        return (200, _admin_status())


def admin_reset() -> Tuple[int, Dict[str, Any]]:
    """POST /api/admin/epassport/reset logic; returns (status, payload).

    Deletes the config and token-state documents (works even when a
    stored blob cannot be decrypted).
    """
    with _LOCK:
        if not cookie_store.get_mongo_uri():
            return _error(500, _MONGO_REQUIRED_MESSAGE, "not_configured")
        try:
            _delete_doc(_MONGO_CONFIG_ID)
            _delete_doc(_MONGO_DOC_ID)
        except _UpstreamError as exc:
            return _error(502, str(exc), "upstream_error")
        return (200, _admin_status())


async def epassport_check(
    body: Any, check_key: Optional[str] = None
) -> Tuple[int, Dict[str, Any]]:
    """POST /api/nid/epassport logic; returns (status, payload)."""
    return await asyncio.to_thread(_check_sync, body, check_key)
