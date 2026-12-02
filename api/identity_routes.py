"""FastAPI routes for the NID/BRN identity check (see identity_check.py).

Registered by register_identity_routes(app) — api/index.py calls it
once after the CORS middleware is set up. Paths are /api/nid/* and
/api/brn/* (the Vercel app routes /api/* to index.py).

No auth on the eight captcha routes, by design: the Family Card panel
calls them from the browser with no token, and a Bearer token in panel
JS would be public. Abuse is bounded by the usage system — each OCR
call is counted against the gemini-2.5-flash quota (see
identity_check._ocr_captcha), and a refused reservation only skips
the OCR guess (the captcha image is still returned, so the user can
type it by hand). The ninth route, POST /api/nid/epassport (see
epassport_nid.py), checks an NID through the e-Passport portal using a
server-side token session; it is optionally gated by the effective
check key (admin panel, else EPASSPORT_CHECK_KEY) via the
x-epassport-key header. The three /api/admin/epassport routes manage
that panel configuration behind require_admin_auth and never return
secret values. The endpoints never log NIDs, BRNs or DOBs.
"""

import asyncio
from typing import Any

from fastapi import Depends, Request
from fastapi.responses import JSONResponse

try:
    from api import epassport_nid, identity_check
except ImportError:  # type: ignore[no-redef]
    import epassport_nid  # type: ignore[no-redef]
    import identity_check  # type: ignore[no-redef]

try:
    from api.auth import require_admin_auth
except ImportError:  # type: ignore[no-redef]
    from auth import require_admin_auth  # type: ignore[no-redef]


async def _read_json_body(request: Request):
    """Decoded JSON body, or None when the body is not valid JSON."""
    try:
        body = await request.json()
    except Exception:
        return None
    return body


def _bad_json():
    return JSONResponse(
        status_code=400,
        content={"ok": False, "error": "invalid JSON body", "code": "bad_request"},
    )


def register_identity_routes(app) -> None:
    """Attach the identity-check and e-Passport admin routes to the app."""

    @app.get("/api/nid/health")
    async def nid_health():
        return {"ok": True}

    @app.post("/api/nid/start")
    async def nid_start():
        status, payload = await identity_check.nid_start()
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/nid/guess")
    async def nid_guess(request: Request):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await identity_check.nid_guess(body)
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/nid/validate")
    async def nid_validate(request: Request):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await identity_check.nid_validate(body)
        return JSONResponse(status_code=status, content=payload)

    @app.get("/api/brn/health")
    async def brn_health():
        return {"ok": True}

    @app.post("/api/brn/start")
    async def brn_start():
        status, payload = await identity_check.brn_start()
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/brn/guess")
    async def brn_guess(request: Request):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await identity_check.brn_guess(body)
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/brn/validate")
    async def brn_validate(request: Request):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await identity_check.brn_validate(body)
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/nid/epassport")
    async def nid_epassport(request: Request):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await epassport_nid.epassport_check(
            body, request.headers.get("x-epassport-key")
        )
        return JSONResponse(status_code=status, content=payload)

    @app.get("/api/admin/epassport")
    async def admin_epassport_status(_: None = Depends(require_admin_auth)):
        return await asyncio.to_thread(epassport_nid.admin_status)

    @app.post("/api/admin/epassport")
    async def admin_epassport_save(
        request: Request,
        _: None = Depends(require_admin_auth),
    ):
        body = await _read_json_body(request)
        if body is None:
            return _bad_json()
        status, payload = await asyncio.to_thread(
            epassport_nid.admin_save, body
        )
        return JSONResponse(status_code=status, content=payload)

    @app.post("/api/admin/epassport/reset")
    async def admin_epassport_reset(_: None = Depends(require_admin_auth)):
        status, payload = await asyncio.to_thread(epassport_nid.admin_reset)
        return JSONResponse(status_code=status, content=payload)
