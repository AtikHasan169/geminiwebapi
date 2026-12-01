import asyncio
import base64
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_API_DIR = str(Path(__file__).resolve().parent)
_PROJECT_ROOT = str(Path(__file__).resolve().parent.parent)
for _p in (_PROJECT_ROOT, _API_DIR):
    if _p not in sys.path:
        sys.path.insert(0, _p)

try:
    from dotenv import load_dotenv
except ImportError:
    def load_dotenv(*_args: Any, **_kwargs: Any) -> bool:
        return False
from fastapi import Depends, FastAPI, HTTPException, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

try:
    from api.auth import (
        clear_session_cookie,
        create_session_token,
        is_auth_required,
        is_request_authenticated,
        require_admin_auth,
        require_api_or_admin_auth,
        set_session_cookie,
        verify_password,
    )
    from api.cookie_store import (
        check_and_reserve_usage,
        clear_cookies,
        get_cookie_status,
        get_usage_snapshot,
        record_completed_usage,
        reset_usage_counters,
        save_cookies,
        update_usage_config,
    )
    from api.gemini_service import (
        THINKING_MODES_CATALOG,
        GenerationServiceError,
        _build_public_models_from_client,
        discover_models,
        normalize_thinking_mode,
        prewarm_gemini_session,
        refresh_cookies_session,
        reset_persistent_client,
        run_stateless_generate,
        run_stateless_generate_stream,
    )
except ImportError:
    from auth import (  # type: ignore[no-redef]
        clear_session_cookie,
        create_session_token,
        is_auth_required,
        is_request_authenticated,
        require_admin_auth,
        require_api_or_admin_auth,
        set_session_cookie,
        verify_password,
    )
    from cookie_store import (  # type: ignore[no-redef]
        check_and_reserve_usage,
        clear_cookies,
        get_cookie_status,
        get_usage_snapshot,
        record_completed_usage,
        reset_usage_counters,
        save_cookies,
        update_usage_config,
    )
    from gemini_service import (  # type: ignore[no-redef]
        THINKING_MODES_CATALOG,
        GenerationServiceError,
        _build_public_models_from_client,
        discover_models,
        normalize_thinking_mode,
        prewarm_gemini_session,
        refresh_cookies_session,
        reset_persistent_client,
        run_stateless_generate,
        run_stateless_generate_stream,
    )

try:
    from api.identity_routes import register_identity_routes
except ImportError:  # type: ignore[no-redef]
    from identity_routes import register_identity_routes  # type: ignore[no-redef]

load_dotenv()

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("gemini_gateway")

ALLOWED_MIME_TYPES = {"image/jpeg", "image/png", "image/webp"}
MIME_TO_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
MAX_TOTAL_UPLOAD_BYTES = 4_500_000
MAX_SINGLE_FILE_BYTES = 4_000_000
DATA_URL_RE = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)

app = FastAPI(title="Gemini Gateway API", version="2.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=[
        "Retry-After",
        "X-RateLimit-Limit-Requests",
        "X-RateLimit-Remaining-Requests",
        "X-RateLimit-Reset-Requests",
        "X-RateLimit-Limit-Tokens",
        "X-RateLimit-Remaining-Tokens",
        "X-RateLimit-Reset-Tokens",
        "X-RateLimit-Model",
        "X-RateLimit-Model-Limit-Day",
        "X-RateLimit-Model-Remaining-Day",
        "X-RateLimit-Model-Limit-RPM",
        "X-RateLimit-Model-Remaining-RPM",
    ],
)

# NID/BRN identity check (no-auth endpoints, usage-counted OCR).
register_identity_routes(app)


@app.on_event("startup")
async def _startup_prewarm() -> None:
    if not os.getenv("VERCEL"):
        try:
            asyncio.create_task(prewarm_gemini_session())
        except Exception:
            pass


class LoginRequest(BaseModel):
    password: str


class CookieUpdateRequest(BaseModel):
    mode: Optional[str] = None
    cookie_header: str = ""
    secure_1psid: str = ""
    secure_1psidts: str = ""
    auth_user: str = ""


class ChatCompletionRequest(BaseModel):
    model: str = "gemini-2.5-flash"
    messages: List[Dict[str, Any]]
    stream: bool = False
    response_format: Optional[Dict[str, Any]] = None
    reasoning_effort: Optional[str] = None
    thinking_mode: Optional[str] = None


def _estimate_tokens(text: str) -> int:
    cleaned = text.strip()
    return max(1, (len(cleaned) + 3) // 4) if cleaned else 0


def _detect_mime_from_bytes(raw: bytes, fallback: str = "image/jpeg") -> str:
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    norm = (fallback or "image/jpeg").split(";")[0].strip().lower()
    if norm == "image/jpg":
        norm = "image/jpeg"
    return norm if norm in ALLOWED_MIME_TYPES else "image/jpeg"


def _decode_base64_bytes(b64_str: str, index: int) -> bytes:
    cleaned = re.sub(r"\s+", "", b64_str or "")
    if not cleaned:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Empty base64 image payload at index {index}.",
        )
    pad = len(cleaned) % 4
    if pad:
        cleaned += "=" * (4 - pad)
    try:
        raw = base64.b64decode(cleaned)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid base64 image string at index {index}.",
        ) from exc
    if not raw:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Empty base64 image payload at index {index}.",
        )
    if len(raw) > MAX_SINGLE_FILE_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Image #{index} exceeds 4 MB limit.",
        )
    return raw


def _stage_image_url(url_str: str, index: int, temp_dir: Path) -> Path:
    trimmed = (url_str or "").strip()
    m = DATA_URL_RE.match(trimmed)
    if m:
        raw = _decode_base64_bytes(m.group(2), index)
        mime = _detect_mime_from_bytes(raw, m.group(1))
        if mime not in ALLOWED_MIME_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported image type ({mime}). Allowed: JPEG, PNG, WEBP.",
            )
        target = temp_dir / f"openai_img_{index}{MIME_TO_EXT[mime]}"
        target.write_bytes(raw)
        return target

    if trimmed.startswith(("http://", "https://")):
        req = urllib.request.Request(trimmed, headers={"User-Agent": "gemini-gateway/2.0"})
        with urllib.request.urlopen(req, timeout=20) as resp:
            ctype = (resp.headers.get("Content-Type") or "image/jpeg").split(";")[0].strip().lower()
            if ctype == "image/jpg":
                ctype = "image/jpeg"
            if ctype not in ALLOWED_MIME_TYPES:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unsupported remote image type ({ctype}).",
                )
            raw = resp.read(MAX_SINGLE_FILE_BYTES + 1)
            if len(raw) > MAX_SINGLE_FILE_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail=f"Remote image #{index} exceeds 4 MB limit.",
                )
            target = temp_dir / f"openai_img_{index}{MIME_TO_EXT[ctype]}"
            target.write_bytes(raw)
            return target

    raw = _decode_base64_bytes(trimmed, index)
    mime = _detect_mime_from_bytes(raw, "image/jpeg")
    target = temp_dir / f"openai_img_{index}{MIME_TO_EXT[mime]}"
    target.write_bytes(raw)
    return target


def _stage_base64_image(b64_data: str, raw_mime: str, index: int, temp_dir: Path) -> Path:
    trimmed = (b64_data or "").strip()
    m = DATA_URL_RE.match(trimmed)
    if m:
        raw = _decode_base64_bytes(m.group(2), index)
        mime = _detect_mime_from_bytes(raw, m.group(1))
    else:
        raw = _decode_base64_bytes(trimmed, index)
        mime = _detect_mime_from_bytes(raw, raw_mime or "image/jpeg")

    if mime not in ALLOWED_MIME_TYPES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported image type ({mime}). Allowed: JPEG, PNG, WEBP.",
        )
    target = temp_dir / f"inline_img_{index}{MIME_TO_EXT[mime]}"
    target.write_bytes(raw)
    return target


def _stage_flexible_image_item(item: Any, index: int, temp_dir: Path) -> Path:
    if isinstance(item, str):
        return _stage_image_url(item, index, temp_dir)
    if isinstance(item, dict):
        raw_mime = str(
            item.get("mime_type") or item.get("mimeType") or item.get("media_type") or "image/jpeg"
        )
        data_val = item.get("data") or item.get("base64") or item.get("url") or item.get("image_url")
        if isinstance(data_val, dict):
            data_val = data_val.get("url") or data_val.get("data")
        if isinstance(data_val, str) and data_val.strip():
            s = data_val.strip()
            if s.startswith(("data:", "http://", "https://")):
                return _stage_image_url(s, index, temp_dir)
            return _stage_base64_image(s, raw_mime, index, temp_dir)
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=f"Invalid image entry at index {index}. Expected base64 string, data: URI, or {{data, mime_type}}.",
    )


@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.get("/api/auth/status")
async def auth_status(request: Request):
    return {
        "authRequired": is_auth_required(),
        "authenticated": is_request_authenticated(request),
    }


@app.post("/api/login")
async def login(body: LoginRequest, request: Request, response: Response):
    if not is_auth_required():
        return {"ok": True}
    if not verify_password(body.password) and not verify_password(body.password.strip()):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid APP_PASSWORD.",
        )
    token = create_session_token()
    set_session_cookie(request, response, token)
    return {"ok": True, "adminToken": token}


@app.post("/api/logout")
async def logout(request: Request, response: Response):
    clear_session_cookie(request, response)
    return {"ok": True}


@app.get("/api/usage")
async def read_public_usage():
    return get_usage_snapshot()


@app.get("/api/admin/usage")
async def read_admin_usage(_: None = Depends(require_admin_auth)):
    return get_usage_snapshot()


@app.post("/api/admin/usage/config")
async def update_admin_usage_config(
    request: Request,
    _: None = Depends(require_admin_auth),
):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Expected JSON object for usage configuration.")
    return update_usage_config(body)


@app.post("/api/admin/usage/reset")
async def reset_admin_usage_counters(_: None = Depends(require_admin_auth)):
    return reset_usage_counters()


@app.get("/api/models")
async def list_api_models():
    status_info = get_cookie_status()
    account_slot = str(status_info.get("authUser") or "")
    try:
        models, live = await discover_models()
    except GenerationServiceError:
        models = _build_public_models_from_client(None)
        live = False

    model_ids = [str(m.get("id") or "") for m in models if m.get("id")]
    usage_snap = get_usage_snapshot(model_ids)
    usage_models = usage_snap.get("models", {})
    enriched_models: List[Dict[str, Any]] = []
    for m in models:
        mid = str(m.get("id") or "")
        item = dict(m)
        if mid and mid in usage_models:
            item["usage"] = usage_models[mid]
        enriched_models.append(item)

    return {
        "models": enriched_models,
        "liveDiscovered": live,
        "accountSlot": account_slot,
        "defaultModel": enriched_models[0]["id"] if enriched_models else "gemini-2.5-flash",
        "thinkingModes": THINKING_MODES_CATALOG,
        "usage": usage_snap,
    }


@app.get("/v1/models")
async def list_openai_models(_: None = Depends(require_api_or_admin_auth)):
    res = await list_api_models()
    now = int(time.time())
    return {
        "object": "list",
        "data": [
            {
                "id": m["id"],
                "object": "model",
                "created": now,
                "owned_by": "google-gemini-web",
            }
            for m in res["models"]  # type: ignore[index]
        ],
    }


@app.get("/api/admin/cookies")
async def read_cookie_status(_: None = Depends(require_admin_auth)):
    return get_cookie_status()


@app.post("/api/admin/cookies")
async def update_cookies(
    body: CookieUpdateRequest,
    _: None = Depends(require_admin_auth),
):
    try:
        save_cookies(
            secure_1psid=body.secure_1psid,
            secure_1psidts=body.secure_1psidts,
            cookie_header=body.cookie_header,
            mode=body.mode,
            auth_user=body.auth_user,
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    await reset_persistent_client()
    try:
        models, _ = await discover_models()
    except GenerationServiceError as exc:
        clear_cookies()
        await reset_persistent_client()
        if exc.status_code in (401, 403):
            return JSONResponse(
                status_code=422,
                content={"detail": exc.message, "code": "GOOGLE_COOKIES_INVALID"},
            )
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

    logger.info("Validated and saved encrypted runtime Google session cookies.")
    status_payload = get_cookie_status()
    status_payload["availableModels"] = models
    return status_payload


@app.post("/api/admin/cookies/refresh")
async def refresh_cookies(_: None = Depends(require_admin_auth)):
    try:
        refresh_info = await refresh_cookies_session()
    except GenerationServiceError as exc:
        if exc.status_code in (401, 403):
            return JSONResponse(
                status_code=422,
                content={"detail": exc.message, "code": "GOOGLE_COOKIES_INVALID"},
            )
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

    status_payload = get_cookie_status()
    status_payload["rotated"] = bool(refresh_info.get("rotated"))
    return status_payload


@app.delete("/api/admin/cookies")
async def remove_cookies(_: None = Depends(require_admin_auth)):
    clear_cookies()
    await reset_persistent_client()
    logger.info("Cleared stored Google session cookies.")
    return get_cookie_status()


PYTHON_EXPORT_FILES = [
    "api/index.py",
    "api/cookie_store.py",
    "api/gemini_service.py",
    "api/auth.py",
    "api/identity_check.py",
    "api/identity_routes.py",
    "requirements.txt",
    "vercel.json",
    "railway.json",
    "Dockerfile",
    "README.md",
]


@app.get("/api/python-bundle")
async def get_python_bundle(_: None = Depends(require_admin_auth)):
    root = Path(__file__).resolve().parent.parent
    files: List[Dict[str, str]] = []
    for rel_path in PYTHON_EXPORT_FILES:
        target = root / rel_path
        if target.is_file():
            try:
                files.append({"path": rel_path, "content": target.read_text(encoding="utf-8")})
            except OSError:
                pass
    return {"files": files}


def _as_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    return str(val or "").strip().lower() in {"1", "true", "yes"}


async def _handle_generate_request(request: Request, fast_mode: bool = False):
    started_at = time.time()
    content_type_hdr = (request.headers.get("content-type") or "").lower()
    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: List[Path] = []
    total_bytes = 0
    default_model = "gemini-3.5-flash-lite" if fast_mode else "gemini-3.6-flash"
    streaming = False

    try:
        if content_type_hdr.startswith("image/") or "application/octet-stream" in content_type_hdr:
            raw_bytes = await request.body()
            if not raw_bytes:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Raw binary image request body is empty.",
                )
            if len(raw_bytes) > MAX_SINGLE_FILE_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail="Image payload exceeds 4 MB limit.",
                )
            mime = _detect_mime_from_bytes(raw_bytes, content_type_hdr)
            if mime not in ALLOWED_MIME_TYPES:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unsupported image type ({mime}). Allowed: JPEG, PNG, WEBP.",
                )
            target_path = temp_dir / f"raw_img_1{MIME_TO_EXT[mime]}"
            target_path.write_bytes(raw_bytes)
            saved_paths.append(target_path)
            total_bytes = len(raw_bytes)

            clean_prompt = str(
                request.query_params.get("prompt")
                or request.headers.get("x-prompt")
                or "Extract all visible text and structured fields into clean JSON."
            ).strip()
            req_model = (
                str(
                    request.query_params.get("model")
                    or request.headers.get("x-model")
                    or default_model
                ).strip()
                or default_model
            )
            raw_thinking_mode = (
                request.query_params.get("thinking_mode")
                or request.headers.get("x-thinking-mode")
            )
            raw_thinking = request.query_params.get("thinking") or request.headers.get("x-thinking")
            use_thinking = _as_bool(raw_thinking) if raw_thinking is not None else False
            resolved_req_thinking_mode = normalize_thinking_mode(
                raw_thinking_mode if raw_thinking_mode is not None else ("off" if fast_mode and not use_thinking else None),
                use_thinking,
            )
            raw_json_mode = request.query_params.get("json_mode") or request.headers.get("x-json-mode")
            use_json = _as_bool(raw_json_mode) if raw_json_mode is not None else fast_mode
            json_schema = None
            use_stream = _as_bool(request.query_params.get("stream") or request.headers.get("x-stream"))
        elif "application/json" in content_type_hdr:
            try:
                body = await request.json()
            except Exception as exc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid JSON request body.",
                ) from exc
            if not isinstance(body, dict):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="JSON request body must be an object.",
                )

            clean_prompt = str(body.get("prompt") or "").strip()
            if not clean_prompt:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Field 'prompt' cannot be empty.",
                )

            req_model = str(body.get("model") or default_model).strip() or default_model
            raw_thinking_mode = body.get("thinking_mode") or body.get("thinkingMode")
            use_thinking = _as_bool(body.get("thinking")) if body.get("thinking") is not None else False
            resolved_req_thinking_mode = normalize_thinking_mode(
                raw_thinking_mode if raw_thinking_mode is not None else ("off" if fast_mode and not use_thinking else None),
                use_thinking,
            )
            use_json = (
                _as_bool(body.get("json_mode"))
                if body.get("json_mode") is not None
                else fast_mode
            )
            json_schema = body.get("json_schema")
            # Opt-in streaming only: default off, so every existing
            # client keeps getting the same single JSON response.
            use_stream = _as_bool(body.get("stream"))

            raw_images = (
                body.get("images")
                if body.get("images") is not None
                else body.get("files")
                if body.get("files") is not None
                else body.get("images_base64")
            )
            image_items: List[Any] = []
            if isinstance(raw_images, list):
                image_items = raw_images
            elif isinstance(raw_images, (str, dict)) and raw_images:
                image_items = [raw_images]

            for idx, item in enumerate(image_items, start=1):
                if isinstance(item, str) and not item.strip():
                    continue
                staged_path = _stage_flexible_image_item(item, idx, temp_dir)
                total_bytes += staged_path.stat().st_size
                if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail="Total upload payload exceeds 4.5 MB limit.",
                    )
                saved_paths.append(staged_path)
        else:
            form = await request.form()
            clean_prompt = str(
                form.get("prompt")
                or request.query_params.get("prompt")
                or request.headers.get("x-prompt")
                or ""
            ).strip()
            if not clean_prompt:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Field 'prompt' cannot be empty.",
                )

            req_model = str(form.get("model") or default_model).strip() or default_model
            raw_thinking_mode = (
                form.get("thinking_mode")
                or request.query_params.get("thinking_mode")
                or request.headers.get("x-thinking-mode")
            )
            use_thinking = _as_bool(form.get("thinking")) if form.get("thinking") is not None else False
            resolved_req_thinking_mode = normalize_thinking_mode(
                raw_thinking_mode if raw_thinking_mode is not None else ("off" if fast_mode and not use_thinking else None),
                use_thinking,
            )
            use_json = (
                _as_bool(form.get("json_mode"))
                if form.get("json_mode") is not None
                else fast_mode
            )
            json_schema = None
            use_stream = _as_bool(form.get("stream"))

            raw_items = [
                *form.getlist("files"),
                *form.getlist("images"),
                *form.getlist("images_base64"),
                *form.getlist("files_base64"),
            ]
            img_idx = 0
            for item in raw_items:
                if hasattr(item, "read"):
                    upload = item
                    if not getattr(upload, "filename", None) and not getattr(upload, "content_type", None):
                        continue
                    img_idx += 1
                    raw_bytes = await upload.read()
                    if not raw_bytes:
                        continue
                    if len(raw_bytes) > MAX_SINGLE_FILE_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                            detail=f"Image #{img_idx} exceeds {MAX_SINGLE_FILE_BYTES // 1_000_000} MB limit.",
                        )
                    ctype = _detect_mime_from_bytes(
                        raw_bytes, (getattr(upload, "content_type", "") or "").lower()
                    )
                    if ctype not in ALLOWED_MIME_TYPES:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Unsupported file type for file #{img_idx}: {ctype or 'unknown'}. Allowed: JPEG, PNG, WEBP.",
                        )
                    total_bytes += len(raw_bytes)
                    if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                            detail="Total upload payload exceeds 4.5 MB limit.",
                        )
                    ext = MIME_TO_EXT[ctype]
                    target_path = temp_dir / f"img_{img_idx}{ext}"
                    target_path.write_bytes(raw_bytes)
                    saved_paths.append(target_path)
                elif isinstance(item, str) and item.strip():
                    img_idx += 1
                    staged_path = _stage_flexible_image_item(item.strip(), img_idx, temp_dir)
                    total_bytes += staged_path.stat().st_size
                    if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                            detail="Total upload payload exceeds 4.5 MB limit.",
                        )
                    saved_paths.append(staged_path)

        est_prompt_tokens = _estimate_tokens(clean_prompt)
        allowed, err_info, rl_headers = check_and_reserve_usage(req_model, est_prompt_tokens)
        if not allowed and err_info:
            return JSONResponse(
                status_code=429,
                headers=rl_headers,
                content={
                    "detail": err_info["message"],
                    "code": "RATE_LIMIT_EXCEEDED",
                    "scope": err_info["scope"],
                    "retry_after": err_info["retryAfter"],
                },
            )

        if use_stream:
            # Opt-in SSE: the same generation, but text arrives as it
            # is written instead of one JSON at the end. Default (no
            # "stream" flag) is unchanged. Usage is recorded when the
            # stream finishes and reported in the final event, since
            # response headers cannot be set after streaming starts.
            # The temp dir is owned by the generator: the outer
            # finally must not delete it before the stream runs.
            streaming = True

            async def generate_sse():
                try:
                    async for event in run_stateless_generate_stream(
                        prompt=clean_prompt,
                        file_paths=saved_paths,
                        requested_model=req_model,
                        thinking_mode=resolved_req_thinking_mode,
                        extended_thinking=use_thinking,
                        json_mode=use_json,
                        json_schema=json_schema,
                    ):
                        if event["type"] == "delta":
                            payload: Dict[str, Any] = {
                                "delta": event["text"],
                                "done": False,
                            }
                            if event.get("reset"):
                                payload["reset"] = True
                            yield f"data: {json.dumps(payload)}\n\n"
                        elif event["type"] == "done":
                            res = event["result"]
                            text = str(res.get("text") or "")
                            thoughts = str(res.get("thoughts") or "")
                            active_model = str(res.get("model") or req_model)
                            active_thinking_mode = str(
                                res.get("thinking_mode") or resolved_req_thinking_mode
                            )
                            thinking_enabled = bool(res.get("thinking_enabled"))
                            prompt_tokens = est_prompt_tokens
                            completion_tokens = _estimate_tokens(text) + (
                                _estimate_tokens(thoughts) if thoughts else 0
                            )
                            record_completed_usage(
                                active_model,
                                prompt_tokens,
                                _estimate_tokens(text),
                                _estimate_tokens(thoughts) if thoughts else 0,
                            )
                            duration_ms = max(
                                1, int(round((time.time() - started_at) * 1000))
                            )
                            yield f"data: {json.dumps({'success': True, 'mode': 'fast_binary' if fast_mode else 'standard', 'model': active_model, 'thinking_mode': active_thinking_mode, 'thinking_enabled': thinking_enabled, 'thoughts': thoughts, 'images_processed': len(saved_paths), 'payload_bytes': total_bytes, 'duration_ms': duration_ms, 'text': text, 'done': True, 'usage': {'prompt_tokens': prompt_tokens, 'completion_tokens': completion_tokens, 'total_tokens': prompt_tokens + completion_tokens}})}\n\n"
                            yield "data: [DONE]\n\n"
                except GenerationServiceError as exc:
                    yield f"data: {json.dumps({'error': exc.message, 'code': exc.code, 'done': True})}\n\n"
                    yield "data: [DONE]\n\n"
                except Exception as exc:  # noqa: BLE001 — surfaced as an SSE error event
                    yield f"data: {json.dumps({'error': str(exc), 'code': 'STREAM_ERROR', 'done': True})}\n\n"
                    yield "data: [DONE]\n\n"
                finally:
                    shutil.rmtree(temp_dir, ignore_errors=True)

            return StreamingResponse(generate_sse(), media_type="text/event-stream")

        gen_res = await run_stateless_generate(
            prompt=clean_prompt,
            file_paths=saved_paths,
            requested_model=req_model,
            extended_thinking=use_thinking,
            thinking_mode=resolved_req_thinking_mode,
            json_mode=use_json,
            json_schema=json_schema,
        )
        text = str(gen_res.get("text") or "")
        thoughts = str(gen_res.get("thoughts") or "")
        active_model = str(gen_res.get("model") or req_model)
        active_thinking_mode = str(gen_res.get("thinking_mode") or resolved_req_thinking_mode)
        thinking_enabled = bool(gen_res.get("thinking_enabled"))

        rl_headers = record_completed_usage(
            active_model,
            est_prompt_tokens,
            _estimate_tokens(text),
            _estimate_tokens(thoughts) if thoughts else 0,
        )

        duration_ms = max(1, int(round((time.time() - started_at) * 1000)))
        return JSONResponse(
            headers=rl_headers,
            content={
                "success": True,
                "mode": "fast_binary" if fast_mode else "standard",
                "model": active_model,
                "thinking_mode": active_thinking_mode,
                "thinking_enabled": thinking_enabled,
                "thoughts": thoughts,
                "images_processed": len(saved_paths),
                "payload_bytes": total_bytes,
                "duration_ms": duration_ms,
                "text": text,
            },
        )
    except GenerationServiceError as exc:
        logger.warning("Generation failed: code=%s status=%d", exc.code, exc.status_code)
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    finally:
        if not streaming:
            shutil.rmtree(temp_dir, ignore_errors=True)


@app.post("/api/generate")
async def generate(
    request: Request,
    _: None = Depends(require_api_or_admin_auth),
):
    return await _handle_generate_request(request, fast_mode=False)


@app.post("/api/generate/fast")
async def generate_fast(
    request: Request,
    _: None = Depends(require_api_or_admin_auth),
):
    return await _handle_generate_request(request, fast_mode=True)


@app.post("/v1/chat/completions")
async def openai_chat_completions(
    body: ChatCompletionRequest,
    _: None = Depends(require_api_or_admin_auth),
):
    if not body.messages:
        raise HTTPException(status_code=400, detail="Field 'messages' cannot be empty.")

    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_oai_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: List[Path] = []

    try:
        prompt_segments: List[str] = []
        img_idx = 0
        for msg in body.messages:
            role = str(msg.get("role") or "user").upper()
            content = msg.get("content")
            if isinstance(content, str):
                if content.strip():
                    prompt_segments.append(
                        content.strip()
                        if len(body.messages) == 1 and role == "USER"
                        else f"{role}: {content.strip()}"
                    )
            elif isinstance(content, list):
                text_bits: List[str] = []
                for part in content:
                    if not isinstance(part, dict):
                        continue
                    ptype = part.get("type")
                    if ptype == "text" and isinstance(part.get("text"), str) and part["text"].strip():
                        text_bits.append(part["text"].strip())
                    elif ptype == "image_url" and part.get("image_url"):
                        img_obj = part["image_url"]
                        url_val = img_obj if isinstance(img_obj, str) else str(img_obj.get("url") or "")
                        if url_val:
                            img_idx += 1
                            saved_paths.append(_stage_image_url(url_val, img_idx, temp_dir))
                if text_bits:
                    joined = "\n".join(text_bits)
                    prompt_segments.append(
                        joined if len(body.messages) == 1 and role == "USER" else f"{role}: {joined}"
                    )

        full_prompt = "\n\n".join(prompt_segments).strip()
        if not full_prompt:
            raise HTTPException(status_code=400, detail="Messages contain no text prompt.")

        total_bytes = sum(p.stat().st_size for p in saved_paths)
        if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Total image payload exceeds 4.5 MB limit.")

        resp_fmt = body.response_format or {}
        use_json = resp_fmt.get("type") in {"json_object", "json_schema"}
        json_schema = (resp_fmt.get("json_schema") or {}).get("schema") if use_json else None

        raw_effort = body.thinking_mode or body.reasoning_effort
        resolved_thinking_mode = normalize_thinking_mode(
            raw_effort,
            "thinking" in body.model.lower(),
        )
        use_thinking = resolved_thinking_mode not in {"off", "auto"} or "thinking" in body.model.lower()

        prompt_tokens = _estimate_tokens(full_prompt)
        allowed, err_info, rl_headers = check_and_reserve_usage(body.model, prompt_tokens)
        if not allowed and err_info:
            return JSONResponse(
                status_code=429,
                headers=rl_headers,
                content={
                    "error": {
                        "message": err_info["message"],
                        "type": "rate_limit_exceeded",
                        "code": "rate_limit_exceeded",
                    }
                },
            )

        gen_res = await run_stateless_generate(
            prompt=full_prompt,
            file_paths=saved_paths,
            requested_model=body.model,
            extended_thinking=use_thinking,
            thinking_mode=resolved_thinking_mode,
            json_mode=use_json,
            json_schema=json_schema,
        )
        text = str(gen_res.get("text") or "")
        thoughts = str(gen_res.get("thoughts") or "")
        active_model = str(gen_res.get("model") or body.model)

        completion_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
        created = int(time.time())
        reasoning_tokens = _estimate_tokens(thoughts) if thoughts else 0
        raw_completion_tokens = _estimate_tokens(text)
        completion_tokens = raw_completion_tokens + reasoning_tokens

        rl_headers = record_completed_usage(
            active_model, prompt_tokens, raw_completion_tokens, reasoning_tokens
        )

        if body.stream:
            async def event_stream():
                delta_payload: Dict[str, Any] = {"role": "assistant", "content": text}
                if thoughts:
                    delta_payload["reasoning_content"] = thoughts
                c1 = {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": active_model,
                    "choices": [
                        {"index": 0, "delta": delta_payload, "finish_reason": None}
                    ],
                }
                c2 = {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": active_model,
                    "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                    "usage": {
                        "prompt_tokens": prompt_tokens,
                        "completion_tokens": completion_tokens,
                        "total_tokens": prompt_tokens + completion_tokens,
                    },
                }
                yield f"data: {json.dumps(c1)}\n\n"
                yield f"data: {json.dumps(c2)}\n\n"
                yield "data: [DONE]\n\n"

            return StreamingResponse(
                event_stream(), media_type="text/event-stream", headers=rl_headers
            )

        message_obj: Dict[str, Any] = {"role": "assistant", "content": text}
        if thoughts:
            message_obj["reasoning_content"] = thoughts

        return JSONResponse(
            headers=rl_headers,
            content={
                "id": completion_id,
                "object": "chat.completion",
                "created": created,
                "model": active_model,
                "choices": [
                    {
                        "index": 0,
                        "message": message_obj,
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            },
        )
    except GenerationServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


def _extract_claude_prompt_and_images(
    body: Dict[str, Any], temp_dir: Optional[Path]
) -> Tuple[str, List[Path]]:
    segments: List[str] = []
    saved_paths: List[Path] = []
    img_idx = 0

    system_val = body.get("system")
    if isinstance(system_val, str) and system_val.strip():
        segments.append(f"SYSTEM: {system_val.strip()}")
    elif isinstance(system_val, list):
        sys_bits = [
            str(b.get("text") or "").strip()
            for b in system_val
            if isinstance(b, dict) and b.get("type") == "text" and str(b.get("text") or "").strip()
        ]
        if sys_bits:
            segments.append("SYSTEM: " + "\n".join(sys_bits))

    messages = body.get("messages") if isinstance(body.get("messages"), list) else []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "user").upper()
        content = msg.get("content")
        if isinstance(content, str):
            if content.strip():
                segments.append(
                    content.strip()
                    if len(messages) == 1 and not system_val and role == "USER"
                    else f"{role}: {content.strip()}"
                )
        elif isinstance(content, list):
            text_bits: List[str] = []
            for block in content:
                if not isinstance(block, dict):
                    continue
                btype = block.get("type")
                if btype == "text" and isinstance(block.get("text"), str) and block["text"].strip():
                    text_bits.append(block["text"].strip())
                elif btype == "image" and isinstance(block.get("source"), dict) and temp_dir is not None:
                    src = block["source"]
                    img_idx += 1
                    if src.get("type") == "base64" and src.get("data"):
                        saved_paths.append(
                            _stage_base64_image(
                                str(src["data"]),
                                str(src.get("media_type") or "image/jpeg"),
                                img_idx,
                                temp_dir,
                            )
                        )
                    elif src.get("type") == "url" and src.get("url"):
                        saved_paths.append(_stage_image_url(str(src["url"]), img_idx, temp_dir))
                elif btype == "tool_result":
                    sub = block.get("content")
                    if isinstance(sub, str) and sub.strip():
                        text_bits.append(sub.strip())
                    elif isinstance(sub, list):
                        for item in sub:
                            if isinstance(item, dict) and item.get("type") == "text" and str(item.get("text") or "").strip():
                                text_bits.append(str(item["text"]).strip())
            if text_bits:
                joined = "\n".join(text_bits)
                segments.append(
                    joined if len(messages) == 1 and not system_val and role == "USER" else f"{role}: {joined}"
                )

    return "\n\n".join(segments).strip(), saved_paths


@app.get("/claude/v1/models")
async def list_claude_models(_: None = Depends(require_api_or_admin_auth)):
    res = await list_api_models()
    models: List[Dict[str, Any]] = res["models"]  # type: ignore[assignment]
    created_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {
        "data": [
            {
                "id": m["id"],
                "display_name": m["displayName"],
                "created_at": created_at,
                "type": "model",
            }
            for m in models
        ],
        "has_more": False,
        "first_id": models[0]["id"] if models else "gemini-2.5-flash",
        "last_id": models[-1]["id"] if models else "gemini-2.5-flash",
    }


@app.post("/v1/messages/count_tokens")
async def claude_count_tokens(
    request: Request,
    _: None = Depends(require_api_or_admin_auth),
):
    body = await request.json()
    full_prompt, _ = _extract_claude_prompt_and_images(body if isinstance(body, dict) else {}, None)
    return {"input_tokens": _estimate_tokens(full_prompt)}


def _resolve_claude_thinking_mode(body: Dict[str, Any], req_model: str) -> str:
    explicit = body.get("thinking_mode") or body.get("thinkingMode")
    if explicit:
        return normalize_thinking_mode(str(explicit), "thinking" in req_model.lower())
    thinking_obj = body.get("thinking") if isinstance(body.get("thinking"), dict) else {}
    t_type = str(thinking_obj.get("type") or "").strip().lower()
    if t_type in {"disabled", "off", "none"}:
        return "off"
    if t_type in {"enabled", "adaptive"}:
        budget = thinking_obj.get("budget_tokens")
        if isinstance(budget, (int, float)):
            if budget <= 0:
                return "off"
            if budget <= 1024:
                return "minimal"
            if budget <= 4096:
                return "low"
            if budget <= 16384:
                return "medium"
            return "high"
        return "high"
    return "high" if "thinking" in req_model.lower() else "auto"


@app.post("/v1/messages")
async def claude_messages(
    request: Request,
    _: None = Depends(require_api_or_admin_auth),
):
    body = await request.json()
    if not isinstance(body, dict) or not isinstance(body.get("messages"), list) or not body["messages"]:
        return JSONResponse(
            status_code=400,
            content={"type": "error", "error": {"type": "invalid_request_error", "message": "Field 'messages' must be a non-empty array."}},
        )

    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_claude_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        full_prompt, saved_paths = _extract_claude_prompt_and_images(body, temp_dir)
        if not full_prompt:
            return JSONResponse(
                status_code=400,
                content={"type": "error", "error": {"type": "invalid_request_error", "message": "Messages contain no text prompt."}},
            )

        total_bytes = sum(p.stat().st_size for p in saved_paths)
        if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
            return JSONResponse(
                status_code=413,
                content={"type": "error", "error": {"type": "invalid_request_error", "message": "Total image payload exceeds 4.5 MB limit."}},
            )

        req_model = str(body.get("model") or "gemini-2.5-flash").strip() or "gemini-2.5-flash"
        resolved_thinking_mode = _resolve_claude_thinking_mode(body, req_model)
        use_thinking = resolved_thinking_mode not in {"off", "auto"} or "thinking" in req_model.lower()

        in_tok = _estimate_tokens(full_prompt)
        allowed, err_info, rl_headers = check_and_reserve_usage(req_model, in_tok)
        if not allowed and err_info:
            return JSONResponse(
                status_code=429,
                headers=rl_headers,
                content={
                    "type": "error",
                    "error": {
                        "type": "rate_limit_error",
                        "message": err_info["message"],
                    },
                },
            )

        gen_res = await run_stateless_generate(
            prompt=full_prompt,
            file_paths=saved_paths,
            requested_model=req_model,
            extended_thinking=use_thinking,
            thinking_mode=resolved_thinking_mode,
        )
        text = str(gen_res.get("text") or "")
        thoughts = str(gen_res.get("thoughts") or "")
        active_model = str(gen_res.get("model") or req_model)

        msg_id = f"msg_{uuid.uuid4().hex[:24]}"
        raw_out_tok = _estimate_tokens(text)
        thought_tok = _estimate_tokens(thoughts) if thoughts else 0
        out_tok = raw_out_tok + thought_tok

        rl_headers = record_completed_usage(active_model, in_tok, raw_out_tok, thought_tok)

        if body.get("stream"):
            async def claude_stream():
                def fmt(evt: str, data: Dict[str, Any]) -> str:
                    return f"event: {evt}\ndata: {json.dumps(data)}\n\n"

                yield fmt(
                    "message_start",
                    {
                        "type": "message_start",
                        "message": {
                            "id": msg_id,
                            "type": "message",
                            "role": "assistant",
                            "model": active_model,
                            "content": [],
                            "stop_reason": None,
                            "stop_sequence": None,
                            "usage": {"input_tokens": in_tok, "output_tokens": 0},
                        },
                    },
                )
                block_idx = 0
                if thoughts:
                    yield fmt("content_block_start", {"type": "content_block_start", "index": block_idx, "content_block": {"type": "thinking", "thinking": ""}})
                    yield fmt("content_block_delta", {"type": "content_block_delta", "index": block_idx, "delta": {"type": "thinking_delta", "thinking": thoughts}})
                    yield fmt("content_block_stop", {"type": "content_block_stop", "index": block_idx})
                    block_idx += 1
                yield fmt("content_block_start", {"type": "content_block_start", "index": block_idx, "content_block": {"type": "text", "text": ""}})
                yield fmt("content_block_delta", {"type": "content_block_delta", "index": block_idx, "delta": {"type": "text_delta", "text": text}})
                yield fmt("content_block_stop", {"type": "content_block_stop", "index": block_idx})
                yield fmt("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": out_tok}})
                yield fmt("message_stop", {"type": "message_stop"})

            return StreamingResponse(
                claude_stream(), media_type="text/event-stream", headers=rl_headers
            )

        content_blocks: List[Dict[str, Any]] = []
        if thoughts:
            content_blocks.append({"type": "thinking", "thinking": thoughts})
        content_blocks.append({"type": "text", "text": text})

        return JSONResponse(
            headers=rl_headers,
            content={
                "id": msg_id,
                "type": "message",
                "role": "assistant",
                "model": active_model,
                "content": content_blocks,
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": in_tok, "output_tokens": out_tok},
            },
        )
    except GenerationServiceError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={"type": "error", "error": {"type": exc.code, "message": exc.message}},
        )
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


@app.get("/v1beta/models")
@app.get("/gemini/v1beta/models")
async def list_gemini_native_models(_: None = Depends(require_api_or_admin_auth)):
    res = await list_api_models()
    models: List[Dict[str, Any]] = res["models"]  # type: ignore[assignment]
    return {
        "models": [
            {
                "name": f"models/{m['id']}",
                "version": "1.0",
                "displayName": m["displayName"],
                "description": m.get("description", ""),
                "inputTokenLimit": 1_000_000,
                "outputTokenLimit": 65_536,
                "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
            }
            for m in models
        ]
    }


@app.get("/v1beta/models/{model_id:path}")
@app.get("/gemini/v1beta/models/{model_id:path}")
async def get_gemini_native_model(
    model_id: str,
    _: None = Depends(require_api_or_admin_auth),
):
    raw_id = re.sub(r"^models/", "", model_id.strip())
    res = await list_api_models()
    models: List[Dict[str, Any]] = res["models"]  # type: ignore[assignment]
    match = next((m for m in models if m["id"] == raw_id), None)
    if match is None:
        raise HTTPException(status_code=404, detail=f"Model models/{raw_id} not found.")
    return {
        "name": f"models/{match['id']}",
        "version": "1.0",
        "displayName": match["displayName"],
        "description": match.get("description", ""),
        "inputTokenLimit": 1_000_000,
        "outputTokenLimit": 65_536,
        "supportedGenerationMethods": ["generateContent", "streamGenerateContent"],
    }


def _resolve_gemini_thinking_mode(gen_cfg: Dict[str, Any], req_model: str) -> str:
    t_cfg = gen_cfg.get("thinkingConfig") or gen_cfg.get("thinking_config")
    if isinstance(t_cfg, dict):
        level = str(t_cfg.get("thinkingLevel") or t_cfg.get("thinking_level") or t_cfg.get("thinkingMode") or "").strip().lower()
        if level:
            return normalize_thinking_mode(level, "thinking" in req_model.lower())
        budget = t_cfg.get("thinkingBudget") if t_cfg.get("thinkingBudget") is not None else t_cfg.get("thinking_budget")
        if isinstance(budget, (int, float)):
            if budget <= 0:
                return "off"
            if budget <= 1024:
                return "minimal"
            if budget <= 4096:
                return "low"
            if budget <= 16384:
                return "medium"
            return "high"
        return "high"
    return "high" if "thinking" in req_model.lower() else "auto"


@app.post("/v1beta/models/{model_action:path}")
@app.post("/gemini/v1beta/models/{model_action:path}")
async def gemini_native_generate(
    model_action: str,
    request: Request,
    _: None = Depends(require_api_or_admin_auth),
):
    if ":" not in model_action:
        raise HTTPException(
            status_code=400,
            detail="Invalid Gemini endpoint. Use /v1beta/models/{model}:generateContent or :streamGenerateContent.",
        )
    req_model, action = model_action.rsplit(":", 1)
    req_model = req_model.strip() or "gemini-2.5-flash"
    action = action.strip()
    if action not in {"generateContent", "streamGenerateContent"}:
        raise HTTPException(status_code=404, detail=f"Unsupported action :{action}.")

    body = await request.json()
    contents = body.get("contents") if isinstance(body, dict) and isinstance(body.get("contents"), list) else []
    if not contents:
        raise HTTPException(status_code=400, detail="Field 'contents' must be a non-empty array.")

    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_native_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    try:
        segments: List[str] = []
        saved_paths: List[Path] = []
        img_idx = 0

        sys_inst = body.get("systemInstruction") or body.get("system_instruction")
        if isinstance(sys_inst, dict) and isinstance(sys_inst.get("parts"), list):
            sys_text = "\n".join(
                str(p.get("text") or "").strip()
                for p in sys_inst["parts"]
                if isinstance(p, dict) and str(p.get("text") or "").strip()
            )
            if sys_text:
                segments.append(f"SYSTEM: {sys_text}")

        for c in contents:
            if not isinstance(c, dict):
                continue
            role = str(c.get("role") or "user").upper()
            text_bits: List[str] = []
            for part in c.get("parts") or []:
                if not isinstance(part, dict):
                    continue
                if isinstance(part.get("text"), str) and part["text"].strip():
                    text_bits.append(part["text"].strip())
                inline = part.get("inlineData") or part.get("inline_data")
                if isinstance(inline, dict) and inline.get("data"):
                    img_idx += 1
                    mime = str(inline.get("mimeType") or inline.get("mime_type") or "image/jpeg")
                    saved_paths.append(_stage_base64_image(str(inline["data"]), mime, img_idx, temp_dir))
                file_data = part.get("fileData") or part.get("file_data")
                if isinstance(file_data, dict):
                    uri = str(file_data.get("fileUri") or file_data.get("file_uri") or "")
                    if uri.startswith(("http://", "https://")):
                        img_idx += 1
                        saved_paths.append(_stage_image_url(uri, img_idx, temp_dir))
            if text_bits:
                joined = "\n".join(text_bits)
                segments.append(
                    joined if len(contents) == 1 and not sys_inst and role == "USER" else f"{role}: {joined}"
                )

        full_prompt = "\n\n".join(segments).strip()
        if not full_prompt:
            raise HTTPException(status_code=400, detail="Contents contain no text prompt.")

        total_bytes = sum(p.stat().st_size for p in saved_paths)
        if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="Total image payload exceeds 4.5 MB limit.")

        gen_cfg = body.get("generationConfig") if isinstance(body.get("generationConfig"), dict) else {}
        resp_mime = str(gen_cfg.get("responseMimeType") or gen_cfg.get("response_mime_type") or "").lower()
        use_json = resp_mime == "application/json"
        json_schema = gen_cfg.get("responseSchema") or gen_cfg.get("response_schema")
        resolved_thinking_mode = _resolve_gemini_thinking_mode(gen_cfg, req_model)
        use_thinking = resolved_thinking_mode not in {"off", "auto"} or "thinking" in req_model.lower()

        in_tok = _estimate_tokens(full_prompt)
        allowed, err_info, rl_headers = check_and_reserve_usage(req_model, in_tok)
        if not allowed and err_info:
            return JSONResponse(
                status_code=429,
                headers=rl_headers,
                content={
                    "error": {
                        "code": 429,
                        "message": err_info["message"],
                        "status": "RESOURCE_EXHAUSTED",
                    }
                },
            )

        gen_res = await run_stateless_generate(
            prompt=full_prompt,
            file_paths=saved_paths,
            requested_model=req_model,
            extended_thinking=use_thinking,
            thinking_mode=resolved_thinking_mode,
            json_mode=use_json,
            json_schema=json_schema,
        )
        text = str(gen_res.get("text") or "")
        thoughts = str(gen_res.get("thoughts") or "")
        active_model = str(gen_res.get("model") or req_model)

        thought_tok = _estimate_tokens(thoughts) if thoughts else 0
        out_tok = _estimate_tokens(text)
        rl_headers = record_completed_usage(active_model, in_tok, out_tok, thought_tok)

        parts_list: List[Dict[str, Any]] = []
        if thoughts:
            parts_list.append({"text": thoughts, "thought": True})
        parts_list.append({"text": text})

        usage_meta: Dict[str, Any] = {
            "promptTokenCount": in_tok,
            "candidatesTokenCount": out_tok,
            "totalTokenCount": in_tok + out_tok + thought_tok,
        }
        if thought_tok:
            usage_meta["thoughtsTokenCount"] = thought_tok

        payload = {
            "candidates": [
                {
                    "content": {"role": "model", "parts": parts_list},
                    "finishReason": "STOP",
                    "index": 0,
                }
            ],
            "usageMetadata": usage_meta,
            "modelVersion": active_model,
        }

        if action == "streamGenerateContent":
            async def gemini_sse():
                yield f"data: {json.dumps(payload)}\n\n"

            return StreamingResponse(
                gemini_sse(), media_type="text/event-stream", headers=rl_headers
            )

        return JSONResponse(content=payload, headers=rl_headers)
    except GenerationServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


if not os.getenv("VERCEL"):
    from fastapi.responses import FileResponse
    from fastapi.staticfiles import StaticFiles

    _root_dir = Path(__file__).resolve().parent.parent
    _dist_dir = _root_dir / "dist"
    _frontend_dir = _root_dir / "frontend"
    _spa_dir = _dist_dir if _dist_dir.is_dir() else (_frontend_dir if _frontend_dir.is_dir() else None)

    if _spa_dir is not None:
        _index_html = _spa_dir / "index.html"

        @app.get("/admin", include_in_schema=False)
        @app.get("/admin/{rest_of_path:path}", include_in_schema=False)
        async def serve_spa_admin(rest_of_path: str = ""):
            return FileResponse(str(_index_html))

        app.mount("/", StaticFiles(directory=str(_spa_dir), html=True), name="frontend")
