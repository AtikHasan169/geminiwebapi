import base64
import json
import logging
import re
import shutil
import tempfile
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Annotated, Any

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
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
    discover_models,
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
DATA_URL_RE = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)

app = FastAPI(title="Gemini Gateway API", version="2.0.0")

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
    mode: str | None = None
    cookie_header: str = ""
    secure_1psid: str = ""
    secure_1psidts: str = ""
    auth_user: str = ""


class ChatCompletionRequest(BaseModel):
    model: str = "gemini-auto"
    messages: list[dict[str, Any]]
    stream: bool = False
    response_format: dict[str, Any] | None = None
    reasoning_effort: str | None = None


def _estimate_tokens(text: str) -> int:
    cleaned = text.strip()
    return max(1, (len(cleaned) + 3) // 4) if cleaned else 0


def _stage_image_url(url_str: str, index: int, temp_dir: Path) -> Path:
    m = DATA_URL_RE.match(url_str)
    if m:
        mime = m.group(1).lower()
        if mime == "image/jpg":
            mime = "image/jpeg"
        if mime not in ALLOWED_MIME_TYPES:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Unsupported image type ({mime}). Allowed: JPEG, PNG, WEBP.",
            )
        raw = base64.b64decode(m.group(2))
        if len(raw) > MAX_SINGLE_FILE_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"Image #{index} exceeds 4 MB limit.",
            )
        target = temp_dir / f"openai_img_{index}{MIME_TO_EXT[mime]}"
        target.write_bytes(raw)
        return target

    if url_str.startswith(("http://", "https://")):
        req = urllib.request.Request(url_str, headers={"User-Agent": "gemini-gateway/2.0"})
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

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="image_url must be a data: URL or http(s) URL.",
    )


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


@app.get("/api/models")
async def list_api_models() -> dict[str, object]:
    try:
        models, live = await discover_models()
        return {"models": models, "liveDiscovered": live}
    except GenerationServiceError:
        models, _ = await discover_models() if False else ([
            {"id": "gemini-auto", "displayName": "Gemini Auto (Account Default)", "category": "auto", "supportsThinking": True},
            {"id": "gemini-pro", "displayName": "Gemini Pro (Best Available Pro)", "category": "pro", "supportsThinking": True},
            {"id": "gemini-flash", "displayName": "Gemini Flash (Fast)", "category": "flash", "supportsThinking": True},
            {"id": "gemini-thinking", "displayName": "Gemini Thinking (Extended Reasoning)", "category": "thinking", "supportsThinking": True},
        ], False)
        return {"models": models, "liveDiscovered": False}


@app.get("/v1/models")
async def list_openai_models(_: None = Depends(require_api_or_admin_auth)) -> dict[str, object]:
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
async def read_cookie_status(_: None = Depends(require_admin_auth)) -> dict[str, object]:
    return get_cookie_status()


@app.post("/api/admin/cookies")
async def update_cookies(
    body: CookieUpdateRequest,
    _: None = Depends(require_admin_auth),
) -> dict[str, object]:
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
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc

    logger.info("Validated and saved encrypted runtime Google session cookies.")
    status_payload = get_cookie_status()
    status_payload["availableModels"] = models
    return status_payload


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
    model: Annotated[str, Form()] = "gemini-auto",
    thinking: Annotated[str, Form()] = "false",
    json_mode: Annotated[str, Form()] = "false",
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

        use_thinking = thinking.strip().lower() in {"1", "true", "yes"}
        use_json = json_mode.strip().lower() in {"1", "true", "yes"}
        text, active_model = await run_stateless_generate(
            prompt=clean_prompt,
            file_paths=saved_paths,
            requested_model=model,
            extended_thinking=use_thinking,
            json_mode=use_json,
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


@app.post("/v1/chat/completions")
async def openai_chat_completions(
    body: ChatCompletionRequest,
    _: None = Depends(require_api_or_admin_auth),
):
    if not body.messages:
        raise HTTPException(status_code=400, detail="Field 'messages' cannot be empty.")

    temp_dir = Path(tempfile.gettempdir()) / f"gemini_gw_oai_{uuid.uuid4().hex}"
    temp_dir.mkdir(parents=True, exist_ok=True)
    saved_paths: list[Path] = []

    try:
        prompt_segments: list[str] = []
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
                text_bits: list[str] = []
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
        use_thinking = body.reasoning_effort == "high" or "thinking" in body.model.lower()

        text, active_model = await run_stateless_generate(
            prompt=full_prompt,
            file_paths=saved_paths,
            requested_model=body.model,
            extended_thinking=use_thinking,
            json_mode=use_json,
            json_schema=json_schema,
        )

        completion_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
        created = int(time.time())
        prompt_tokens = _estimate_tokens(full_prompt)
        completion_tokens = _estimate_tokens(text)

        if body.stream:
            async def event_stream():
                c1 = {
                    "id": completion_id,
                    "object": "chat.completion.chunk",
                    "created": created,
                    "model": active_model,
                    "choices": [
                        {"index": 0, "delta": {"role": "assistant", "content": text}, "finish_reason": None}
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

            return StreamingResponse(event_stream(), media_type="text/event-stream")

        return JSONResponse(
            content={
                "id": completion_id,
                "object": "chat.completion",
                "created": created,
                "model": active_model,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": text},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            }
        )
    except GenerationServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.message) from exc
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)


_frontend_dir = Path(__file__).resolve().parent.parent / "frontend"
if _frontend_dir.is_dir():
    app.mount("/", StaticFiles(directory=str(_frontend_dir), html=True), name="frontend")
