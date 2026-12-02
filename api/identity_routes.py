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
server-side token session; it is optionally gated by the
x-epassport-key header when EPASSPORT_CHECK_KEY is set. The endpoints
never log NIDs, BRNs or DOBs.
"""

from typing import Any

from fastapi import Request
from fastapi.responses import JSONResponse

try:
    from api import epassport_nid, identity_check
except ImportError:  # type: ignore[no-redef]
    import epassport_nid  # type: ignore[no-redef]
    import identity_check  # type: ignore[no-redef]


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
    """Attach the nine identity-check routes to the FastAPI app."""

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
