import logging
import shutil
import tempfile
import uuid
from pathlib import Path
from typing import Annotated

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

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
from api.cookie_store import clear_cookies, get_cookie_status, save_cookies
from api.gemini_service import (
    GenerationServiceError,
    reset_persistent_client,
    run_stateless_generate,
)

load_dotenv()

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("gemini_gateway")

ALLOWED_MIME_TYPES = {"image/jpeg", "image/png", "image/webp"}
MIME_TO_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
MAX_TOTAL_UPLOAD_BYTES = 4_500_000
MAX_SINGLE_FILE_BYTES = 4_000_000

app = FastAPI(title="Gemini Gateway API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)


class LoginRequest(BaseModel):
    password: str


class CookieUpdateRequest(BaseModel):
    secure_1psid: str
    secure_1psidts: str


@app.get("/api/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/auth/status")
async def auth_status(request: Request) -> dict[str, bool]:
    return {
        "authRequired": is_auth_required(),
        "authenticated": is_request_authenticated(request),
    }


@app.post("/api/login")
async def login(body: LoginRequest, request: Request, response: Response) -> dict[str, object]:
    if not is_auth_required():
        return {"ok": True}
    if not verify_password(body.password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid APP_PASSWORD.",
        )
    token = create_session_token()
    set_session_cookie(request, response, token)
    return {"ok": True, "adminToken": token}


@app.post("/api/logout")
async def logout(request: Request, response: Response) -> dict[str, bool]:
    clear_session_cookie(request, response)
    return {"ok": True}


@app.get("/api/admin/cookies")
async def read_cookie_status(_: None = Depends(require_admin_auth)) -> dict[str, object]:
    return get_cookie_status()


@app.post("/api/admin/cookies")
async def update_cookies(
    body: CookieUpdateRequest,
    _: None = Depends(require_admin_auth),
) -> dict[str, object]:
    try:
        save_cookies(body.secure_1psid, body.secure_1psidts)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    await reset_persistent_client()
    logger.info("Updated encrypted runtime Google session cookies.")
    return get_cookie_status()


@app.delete("/api/admin/cookies")
async def remove_cookies(_: None = Depends(require_admin_auth)) -> dict[str, object]:
    clear_cookies()
    await reset_persistent_client()
    logger.info("Cleared stored Google session cookies.")
    return get_cookie_status()


@app.post("/api/generate")
async def generate(
    prompt: Annotated[str, Form()],
    files: Annotated[list[UploadFile] | None, File()] = None,
    images: Annotated[list[UploadFile] | None, File()] = None,
    model: Annotated[str, Form()] = "pro",
    _: None = Depends(require_api_or_admin_auth),
) -> JSONResponse:
    clean_prompt = prompt.strip()
    if not clean_prompt:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Field 'prompt' cannot be empty.",
        )

    uploads = [u for u in [*(files or []), *(images or [])] if u.filename or u.content_type]
    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: list[Path] = []
    total_bytes = 0

    try:
        for idx, upload in enumerate(uploads, start=1):
            content_type = (upload.content_type or "").lower()
            if content_type not in ALLOWED_MIME_TYPES:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Unsupported file type for file #{idx}: {content_type or 'unknown'}. Allowed: JPEG, PNG, WEBP.",
                )
            raw_bytes = await upload.read()
            if not raw_bytes:
                continue
            if len(raw_bytes) > MAX_SINGLE_FILE_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail=f"Image #{idx} exceeds {MAX_SINGLE_FILE_BYTES // 1_000_000} MB limit.",
                )
            total_bytes += len(raw_bytes)
            if total_bytes > MAX_TOTAL_UPLOAD_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail="Total upload payload exceeds 4.5 MB limit.",
                )
            ext = MIME_TO_EXT[content_type]
            target_path = temp_dir / f"img_{idx}{ext}"
            target_path.write_bytes(raw_bytes)
            saved_paths.append(target_path)

        logger.info("Running stateless generation: images=%d model=%s", len(saved_paths), model)
        text, active_model = await run_stateless_generate(
            prompt=clean_prompt,
            file_paths=saved_paths,
            requested_model=model,
        )

        return JSONResponse(
            content={
                "success": True,
                "model": active_model,
                "text": text,
            }
        )
    except GenerationServiceError as exc:
        logger.warning("Generation failed: code=%s status=%d", exc.code, exc.status_code)
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


_frontend_dir = Path(__file__).resolve().parent.parent / "frontend"
if _frontend_dir.is_dir():
    app.mount("/", StaticFiles(directory=str(_frontend_dir), html=True), name="frontend")
