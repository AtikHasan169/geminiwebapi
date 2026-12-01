import hashlib
import hmac
import os
import secrets
import time
from typing import Optional
from fastapi import HTTPException, Request, Response, status

SESSION_COOKIE_NAME = "gateway_session"
SESSION_TTL_SECONDS = 60 * 60 * 12  # 12 hours

_EPHEMERAL_SECRET = secrets.token_hex(32)


def _clean_env_value(val: str) -> str:
    cleaned = (val or "").strip()
    if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in {'"', "'"}:
        cleaned = cleaned[1:-1].strip()
    return cleaned


def get_app_password() -> str:
    for env_key in ("APP_PASSWORD", "ADMIN_PASSWORD", "GATEWAY_PASSWORD", "VITE_APP_PASSWORD"):
        val = _clean_env_value(os.getenv(env_key, ""))
        if val:
            return val
    return ""


def is_auth_required() -> bool:
    return bool(get_app_password())


def _get_signing_key() -> bytes:
    explicit = _clean_env_value(os.getenv("SESSION_SECRET", "")) or _clean_env_value(
        os.getenv("COOKIE_ENCRYPTION_SECRET", "")
    )
    if explicit:
        return explicit.encode("utf-8")
    pwd = get_app_password()
    if pwd:
        return hmac.new(pwd.encode("utf-8"), b"gemini-gateway-session-key", hashlib.sha256).digest()
    return _EPHEMERAL_SECRET.encode("utf-8")


def create_session_token() -> str:
    issued_at = str(int(time.time()))
    nonce = secrets.token_hex(8)
    payload = f"{issued_at}.{nonce}"
    sig = hmac.new(_get_signing_key(), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}.{sig}"


def verify_session_token(token: Optional[str]) -> bool:
    if not token:
        return False
    parts = token.split(".")
    if len(parts) != 3:
        return False
    issued_at_str, nonce, provided_sig = parts
    if not issued_at_str.isdigit() or not nonce:
        return False
    issued_at = int(issued_at_str)
    if time.time() - issued_at > SESSION_TTL_SECONDS:
        return False
    payload = f"{issued_at_str}.{nonce}"
    expected_sig = hmac.new(_get_signing_key(), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(provided_sig, expected_sig)


def verify_password(candidate: str) -> bool:
    configured = get_app_password()
    if not configured:
        return True
    cleaned_candidate = _clean_env_value(candidate)
    return hmac.compare_digest(
        candidate.encode("utf-8"), configured.encode("utf-8")
    ) or hmac.compare_digest(
        cleaned_candidate.encode("utf-8"), configured.encode("utf-8")
    )


def _extract_admin_token(request: Request) -> Optional[str]:
    header_token = request.headers.get("x-admin-token", "").strip()
    if header_token:
        return header_token
    auth_header = request.headers.get("authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        candidate = auth_header[7:].strip()
        if verify_session_token(candidate):
            return candidate
    return request.cookies.get(SESSION_COOKIE_NAME)


def is_request_authenticated(request: Request) -> bool:
    if not is_auth_required():
        return True
    if verify_session_token(_extract_admin_token(request)):
        return True
    auth_header = request.headers.get("authorization", "").strip()
    if auth_header.lower().startswith("bearer ") and verify_password(auth_header[7:].strip()):
        return True
    api_key = request.headers.get("x-api-key", "").strip()
    if api_key and verify_password(api_key):
        return True
    return False


def require_admin_auth(request: Request) -> None:
    """Require valid signed admin cookie, X-Admin-Token, or APP_PASSWORD header when APP_PASSWORD is set."""
    if not is_auth_required():
        return
    if is_request_authenticated(request):
        return
    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Admin sign-in required.",
    )


def require_api_or_admin_auth(request: Request) -> None:
    """
    Authenticate external script requests via Authorization: Bearer <APP_PASSWORD>,
    X-API-Key / x-api-key, x-goog-api-key, ?key=, or an active admin session.
    """
    if not is_auth_required():
        return

    auth_header = request.headers.get("authorization", "").strip()
    if auth_header.lower().startswith("bearer "):
        candidate = auth_header[7:].strip()
        if verify_password(candidate) or verify_session_token(candidate):
            return

    api_key = request.headers.get("x-api-key", "").strip()
    if api_key and verify_password(api_key):
        return

    goog_key = request.headers.get("x-goog-api-key", "").strip()
    if goog_key and verify_password(goog_key):
        return

    query_key = request.query_params.get("key", "").strip()
    if query_key and verify_password(query_key):
        return

    if verify_session_token(_extract_admin_token(request)):
        return

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Unauthorized. Provide Authorization: Bearer <APP_PASSWORD>, X-API-Key, x-goog-api-key, ?key=, or sign in.",
    )


def _is_https_request(request: Request) -> bool:
    proto = request.headers.get("x-forwarded-proto", "").lower()
    return request.url.scheme == "https" or "https" in proto


def _append_partitioned_cookie_attr(response: Response) -> None:
    try:
        cookie_prefix = f"{SESSION_COOKIE_NAME}=".encode("latin-1")
        updated_raw = []
        for k, v in response.raw_headers:
            if (
                k.lower() == b"set-cookie"
                and v.lstrip().startswith(cookie_prefix)
                and b"partitioned" not in v.lower()
            ):
                v = v + b"; Partitioned"
            updated_raw.append((k, v))
        response.raw_headers = updated_raw
    except Exception:
        pass


def set_session_cookie(request: Request, response: Response, token: str) -> None:
    is_https = _is_https_request(request)
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_TTL_SECONDS,
        httponly=True,
        samesite="none" if is_https else "lax",
        secure=is_https,
        path="/",
    )
    if is_https:
        _append_partitioned_cookie_attr(response)


def clear_session_cookie(request: Request, response: Response) -> None:
    is_https = _is_https_request(request)
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        httponly=True,
        samesite="none" if is_https else "lax",
        secure=is_https,
        path="/",
    )
    if is_https:
        _append_partitioned_cookie_attr(response)
