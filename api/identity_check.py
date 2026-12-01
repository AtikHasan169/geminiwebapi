"""NID + BRN identity-check logic for the Gemini web API gateway.

Port of the /__nid__/ and /__brn__/ proxy in the Family Card dummy site
(~/workspace/family-card-dummy-site/api_server.py), adapted for this
FastAPI app running on Vercel serverless:

  * The bookmarklet panel (browser JS) cannot call services.nidw.gov.bd
    or everify.bdris.gov.bd directly (neither sends CORS headers), so
    these endpoints proxy the two government-site workflows:
      NID:  GET /nid-pub/claim-account (CSRF) -> GET captcha image ->
            OCR the captcha (separate /guess call) ->
            POST /nid-pub/claim-account/validate
      BRN:  GET / (tokens + captcha GIF) -> OCR + solve the maths
            captcha server-side (separate /guess call) ->
            POST /UBRNVerification/Search
    Start returns the session + captcha image at once, WITHOUT
    waiting for OCR (v4.9.116), so the panel can show the captcha
    immediately and let the user type while the AI reads; the image
    rides inside the signed session blob, and /guess OCRs it.
  * OCR goes through this project's own run_stateless_generate
    (gemini-2.5-flash, json_mode), so no external OCR token is needed.
  * Sessions are STATELESS: start returns an opaque HMAC-signed blob
    (cookies + CSRF/hidden fields + expiry, ~10 min). Vercel may route
    start and validate to different instances, so nothing is kept in
    memory. The secret is IDENTITY_SESSION_SECRET, falling back to
    APP_PASSWORD; with neither set the endpoints answer 500
    "not_configured". Trade-off vs the dummy's in-memory sessions: a
    blob is replayable inside its 10-minute window (the government
    sites themselves reject a reused captcha, so a replay surfaces as
    a normal FAILURE, not a false success).
  * No auth on these endpoints: the panel calls them from the browser
    with no token, and a Bearer token in panel JS would be public.
    Each OCR call is counted through the existing usage system
    (check_and_reserve_usage / record_completed_usage, model
    gemini-2.5-flash) so the project's quotas bound abuse. If the
    quota is exhausted the /guess call returns ocr_ok false, but
    start still returns the captcha image, so the user can type it
    by hand.

Stdlib only for the upstream calls (urllib + http.cookiejar). Never
logs NIDs, BRNs, DOBs or the session secret.
"""

import asyncio
import base64
import hashlib
import hmac
import http.cookiejar
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from api.cookie_store import check_and_reserve_usage, record_completed_usage
    from api.gemini_service import GenerationServiceError, run_stateless_generate
except ImportError:  # type: ignore[no-redef]
    from cookie_store import check_and_reserve_usage, record_completed_usage  # type: ignore[no-redef]
    from gemini_service import GenerationServiceError, run_stateless_generate  # type: ignore[no-redef]

# ---------------------------------------------------------------------------
# Config
# ---------------------------------------------------------------------------

NID_BASE = os.environ.get("NID_BASE_URL", "https://services.nidw.gov.bd").rstrip("/")
BRN_BASE = os.environ.get("BRN_BASE_URL", "https://everify.bdris.gov.bd").rstrip("/")
OCR_MODEL = os.environ.get("IDENTITY_OCR_MODEL", "gemini-3.5-flash-lite")
OCR_TIMEOUT_S = 20
SESSION_TTL = 600  # seconds; blob expiry, also the reuse window
UPSTREAM_TIMEOUT_S = 30

CAPTCHA_PROMPT = (
    "Read the exact captcha characters shown in this image.\n"
    'Return ONLY JSON in this format: {"captcha": "..."} with no markdown or extra text.'
)

_NID_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}


def _estimate_tokens(text: str) -> int:
    cleaned = (text or "").strip()
    return max(1, (len(cleaned) + 3) // 4) if cleaned else 0


# ---------------------------------------------------------------------------
# Stateless session blob (HMAC-signed)
# ---------------------------------------------------------------------------


def _session_secret() -> Optional[str]:
    secret = os.environ.get("IDENTITY_SESSION_SECRET") or os.environ.get("APP_PASSWORD")
    return secret.strip() if secret and secret.strip() else None


def _sign_session(payload: Dict[str, Any]) -> Optional[str]:
    """Sign a session payload dict -> opaque blob, or None if unconfigured."""
    secret = _session_secret()
    if not secret:
        return None
    body = base64.urlsafe_b64encode(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode()
    ).rstrip(b"=")
    sig = hmac.new(
        secret.encode(), body, hashlib.sha256
    ).digest()
    sig_b64 = base64.urlsafe_b64encode(sig).rstrip(b"=")
    return (body + b"." + sig_b64).decode()


def _verify_session(blob: Any, kind: str) -> Optional[Dict[str, Any]]:
    """Verify a blob for the given kind ("nid"/"brn") -> payload or None."""
    if not isinstance(blob, str) or "." not in blob:
        return None
    secret = _session_secret()
    if not secret:
        return None
    body_b64, _, sig_b64 = blob.partition(".")
    try:
        expect = hmac.new(
            secret.encode(), body_b64.encode(), hashlib.sha256
        ).digest()
        given = base64.urlsafe_b64decode(sig_b64 + "=" * (-len(sig_b64) % 4))
        if not hmac.compare_digest(expect, given):
            return None
        payload = json.loads(
            base64.urlsafe_b64decode(body_b64 + "=" * (-len(body_b64) % 4)).decode()
        )
    except Exception:
        return None
    if not isinstance(payload, dict):
        return None
    if payload.get("kind") != kind:
        return None
    if not isinstance(payload.get("exp"), (int, float)) or payload["exp"] < time.time():
        return None
    return payload


def _cookies_to_list(jar: http.cookiejar.CookieJar) -> List[Dict[str, Any]]:
    out = []
    for c in jar:
        out.append(
            {
                "name": c.name,
                "value": c.value,
                "domain": c.domain,
                "path": c.path,
                "secure": bool(c.secure),
                "expires": c.expires,
            }
        )
    return out


def _cookies_from_list(items: Any) -> http.cookiejar.CookieJar:
    jar = http.cookiejar.CookieJar()
    if not isinstance(items, list):
        return jar
    for it in items:
        if not isinstance(it, dict) or not it.get("name"):
            continue
        try:
            jar.set_cookie(
                http.cookiejar.Cookie(
                    version=0,
                    name=str(it["name"]),
                    value=str(it.get("value") or ""),
                    port=None,
                    port_specified=False,
                    domain=str(it.get("domain") or ""),
                    domain_specified=True,
                    domain_initial_dot=False,
                    path=str(it.get("path") or "/"),
                    path_specified=True,
                    secure=bool(it.get("secure")),
                    expires=it.get("expires"),
                    discard=True,
                    comment=None,
                    comment_url=None,
                    rest={},
                    rfc2109=False,
                )
            )
        except Exception:
            continue
    return jar


# ---------------------------------------------------------------------------
# OCR through run_stateless_generate
# ---------------------------------------------------------------------------


def _parse_captcha_text(raw: str) -> str:
    """Extract the captcha string from a model reply (same rules as the
    dummy proxy's _ocr_captcha: JSON object, fenced JSON, or bare text)."""
    if not raw:
        return ""
    cleaned = re.sub(
        r"^```(?:json)?\s*|\s*```$",
        "",
        raw.strip(),
        flags=re.IGNORECASE,
    ).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict) and "captcha" in parsed:
            return str(parsed["captcha"]).strip()
        return cleaned.strip('"').strip()
    except json.JSONDecodeError:
        return cleaned.strip('"').strip()


async def _ocr_captcha(
    image_bytes: bytes, mime: str = "image/png", label: str = "ocr"
) -> Tuple[str, str]:
    """OCR guess for a captcha image, as (guess, error).

    error is '' on success, 'timeout' when the OCR did not answer in
    time, 'failed' for anything else (including an exhausted usage
    quota — start still returns the image so the user can type the
    captcha by hand). Never raises. A fast failure (the first attempt
    dying in under 10s — a dropped call, not a timeout) is retried
    once, mirroring the dummy proxy.
    """
    # Usage quota bounds abuse (these endpoints have no auth by design).
    # A refused reservation only skips the OCR guess, it never fails start.
    try:
        allowed, _err, _headers = check_and_reserve_usage(
            OCR_MODEL, _estimate_tokens(CAPTCHA_PROMPT)
        )
    except Exception:
        allowed = True
    if not allowed:
        print("[%s] OCR: usage quota exhausted, skipping guess" % label, file=sys.stderr, flush=True)
        return ("", "failed")

    suffix = ".gif" if mime == "image/gif" else ".png"
    for attempt in (1, 2):
        started = time.time()
        tmp_path = None
        try:
            fd, tmp_name = tempfile.mkstemp(prefix="identity_captcha_", suffix=suffix)
            tmp_path = Path(tmp_name)
            with os.fdopen(fd, "wb") as f:
                f.write(image_bytes)
            result = await asyncio.wait_for(
                run_stateless_generate(
                    CAPTCHA_PROMPT,
                    [tmp_path],
                    requested_model=OCR_MODEL,
                    thinking_mode="off",
                    json_mode=False,
                ),
                timeout=OCR_TIMEOUT_S,
            )
            text = str((result or {}).get("text") or "")
            thoughts = str((result or {}).get("thoughts") or "")
            try:
                record_completed_usage(
                    OCR_MODEL,
                    _estimate_tokens(CAPTCHA_PROMPT),
                    _estimate_tokens(text),
                    _estimate_tokens(thoughts),
                )
            except Exception:
                pass
            guess = _parse_captcha_text(text)
            if guess:
                return (guess, "")
            if attempt == 1 and time.time() - started < 10:
                await asyncio.sleep(0.5)
                continue
            print(
                "[%s] OCR: service answered but no captcha text (attempt %d)"
                % (label, attempt),
                file=sys.stderr,
                flush=True,
            )
            return ("", "failed")
        except asyncio.TimeoutError:
            print(
                "[%s] OCR timeout after %.1fs" % (label, time.time() - started),
                file=sys.stderr,
                flush=True,
            )
            return ("", "timeout")
        except Exception as exc:
            elapsed = time.time() - started
            if attempt == 1 and elapsed < 10:
                await asyncio.sleep(0.5)
                continue
            kind = "timeout" if elapsed >= OCR_TIMEOUT_S - 1 else "failed"
            print(
                "[%s] OCR %s after %.1fs (attempt %d): %s"
                % (label, kind, elapsed, attempt, exc),
                file=sys.stderr,
                flush=True,
            )
            return ("", kind)
        finally:
            if tmp_path is not None:
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
    return ("", "failed")


# ---------------------------------------------------------------------------
# Shared upstream helpers (sync; run via asyncio.to_thread)
# ---------------------------------------------------------------------------


def _open(url: str, headers: Dict[str, str], jar: http.cookiejar.CookieJar,
          data: Optional[bytes] = None, method: Optional[str] = None,
          timeout: int = UPSTREAM_TIMEOUT_S) -> bytes:
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with opener.open(req, timeout=timeout) as resp:
        return resp.read()


class _FieldParser(HTMLParser):
    """Collect input/select/textarea fields from a partial-view HTML page."""

    def __init__(self):
        super().__init__()
        self.fields = []

    def handle_starttag(self, tag, attrs):
        if tag in ("input", "select", "textarea"):
            a = dict(attrs)
            self.fields.append(
                {
                    "tag": tag,
                    "name": a.get("name"),
                    "id": a.get("id"),
                    "type": a.get("type"),
                    "value": a.get("value"),
                }
            )


# ---------------------------------------------------------------------------
# NID (services.nidw.gov.bd claim-account)
# ---------------------------------------------------------------------------


def _nid_fetch_page_and_captcha() -> Tuple[str, bytes, http.cookiejar.CookieJar]:
    jar = http.cookiejar.CookieJar()
    page = _open(
        NID_BASE + "/nid-pub/claim-account", _NID_HEADERS, jar
    ).decode("utf-8", "ignore")
    match = re.search(r'<meta name="_csrf" content="([^"]+)"', page)
    if not match:
        raise ValueError("CSRF token not found on claim-account page")
    csrf = match.group(1)
    image = _open(
        "%s/nid-pub/captcha/?t=%d" % (NID_BASE, int(time.time() * 1000)),
        _NID_HEADERS,
        jar,
    )
    return csrf, image, jar


def _nid_post_validate(
    jar: http.cookiejar.CookieJar, csrf: str, req: Dict[str, Any]
) -> Dict[str, Any]:
    form = urllib.parse.urlencode(
        {
            "nid": req["nid"],
            "day": req["day"],
            "month": req["month"],
            "year": req["year"],
            "captcha": req["captcha"],
        }
    ).encode()
    headers = dict(_NID_HEADERS)
    headers["X-CSRF-TOKEN"] = csrf
    headers["Content-Type"] = "application/x-www-form-urlencoded"
    raw = _open(
        NID_BASE + "/nid-pub/claim-account/validate", headers, jar, data=form, method="POST"
    ).decode("utf-8", "ignore")
    return json.loads(raw)


def _nid_fetch_partial(
    jar: http.cookiejar.CookieJar, template: str
) -> Optional[List[Dict[str, Any]]]:
    if template.startswith("/claim-account/"):
        partial_url = NID_BASE + "/nid-pub" + template
    else:
        partial_url = NID_BASE + template
    html = _open(partial_url, _NID_HEADERS, jar).decode("utf-8", "ignore")
    parser = _FieldParser()
    parser.feed(html)
    return parser.fields


async def nid_start() -> Tuple[int, Dict[str, Any]]:
    """Fetch CSRF + captcha from the NID site; returns (status, payload)."""
    if _session_secret() is None:
        return (
            500,
            {
                "ok": False,
                "error": "identity check not configured (IDENTITY_SESSION_SECRET or APP_PASSWORD)",
                "code": "not_configured",
            },
        )
    try:
        csrf, image, jar = await asyncio.to_thread(_nid_fetch_page_and_captcha)
    except Exception as exc:
        return (
            502,
            {
                "ok": False,
                "error": "NID site unreachable: %s" % exc,
                "code": "nid_unreachable",
            },
        )

    # (v4.9.116) Start returns the session + image at once — the OCR
    # read is a separate /guess call, so the panel can show the
    # captcha immediately and let the user type while the AI reads.
    # The image rides inside the signed blob so /guess can OCR it.
    blob = _sign_session(
        {
            "kind": "nid",
            "exp": time.time() + SESSION_TTL,
            "csrf": csrf,
            "cookies": _cookies_to_list(jar),
            "image_b64": base64.b64encode(image).decode(),
            "mime": "image/png",
        }
    )
    if blob is None:
        return (
            500,
            {"ok": False, "error": "identity check not configured", "code": "not_configured"},
        )
    return (
        200,
        {
            "ok": True,
            "session_id": blob,
            "captcha_image": "data:image/png;base64," + base64.b64encode(image).decode(),
        },
    )


async def nid_guess(body: Any) -> Tuple[int, Dict[str, Any]]:
    """OCR the captcha for a signed session blob.

    Does NOT consume the session (validate does that — a blob is
    replayable inside its window, and the NID site itself rejects
    a reused captcha). OCR failure must not fail the call: guess ""
    + ocr_ok false, and ocr_error says why (no_token / timeout /
    failed) so the panel can say so instead of a bare "captcha
    unreadable". A blob without an embedded image (from before
    v4.9.116) is a bad session.
    """
    req, err = _check_validate_body(body, ())
    if err is not None:
        return err
    sess = _verify_session(req.get("session_id"), "nid")
    if sess is None or not sess.get("image_b64"):
        return (
            400,
            {"ok": False, "error": "session expired", "code": "bad_session"},
        )
    try:
        image = base64.b64decode(sess["image_b64"])
    except Exception:
        return (
            400,
            {"ok": False, "error": "session expired", "code": "bad_session"},
        )
    guess, ocr_err = await _ocr_captcha(image, sess.get("mime") or "image/png", label="nid")
    return (
        200,
        {
            "ok": True,
            "captcha_guess": guess,
            "ocr_ok": bool(guess),
            "ocr_error": ocr_err,
        },
    )


def _bad_request(message: str) -> Tuple[int, Dict[str, Any]]:
    return (400, {"ok": False, "error": message, "code": "bad_request"})


def _check_validate_body(req: Any, fields: Tuple[str, ...]):
    """Validate a decoded validate body -> (req dict | None, error tuple)."""
    if not isinstance(req, dict):
        return None, _bad_request("invalid JSON body")
    sid = req.get("session_id")
    if not sid:
        return None, (400, {"ok": False, "error": "session expired", "code": "bad_session"})
    for field in fields:
        if req.get(field) in (None, ""):
            return None, _bad_request("missing field: %s" % field)
    return req, None


async def nid_validate(body: Any) -> Tuple[int, Dict[str, Any]]:
    """Validate NID+DOB+captcha against the signed session blob.

    The blob is stateless, so unlike the dummy's in-memory session it
    is NOT consumed — it stays usable until its 10-minute expiry (the
    NID site itself rejects a reused captcha, so a replay surfaces
    as a normal FAILURE). Returns (status, payload).
    """
    req, err = _check_validate_body(body, ("nid", "day", "month", "year", "captcha"))
    if err is not None:
        return err
    sess = _verify_session(req.get("session_id"), "nid")
    if sess is None:
        return (400, {"ok": False, "error": "session expired", "code": "bad_session"})
    jar = _cookies_from_list(sess.get("cookies"))
    try:
        result = await asyncio.to_thread(
            _nid_post_validate, jar, sess.get("csrf") or "", req
        )
    except Exception as exc:
        return (
            502,
            {
                "ok": False,
                "error": "NID site unreachable: %s" % exc,
                "code": "nid_unreachable",
            },
        )

    payload: Dict[str, Any] = {"ok": True, "result": result}
    if isinstance(result, dict) and result.get("status") == "SUCCESS":
        template = (result.get("success") or {}).get("template")
        if template:
            try:
                fields = await asyncio.to_thread(_nid_fetch_partial, jar, template)
                payload["fields"] = fields
            except Exception:
                # Partial-view fetch failure: still return the validate
                # result, just without fields.
                pass
    return (200, payload)


# ---------------------------------------------------------------------------
# BRN (everify.bdris.gov.bd)
# ---------------------------------------------------------------------------


def _brn_headers() -> Dict[str, str]:
    return {
        "User-Agent": (
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Origin": BRN_BASE,
        "Referer": BRN_BASE + "/",
    }


def _input_value(page: str, name: str) -> Optional[str]:
    """Value of the hidden <input name=...> on a page, any attr order."""
    m = re.search(r'<input[^>]*name="%s"[^>]*>' % re.escape(name), page)
    if not m:
        return None
    v = re.search(r'value="([^"]*)"', m.group(0))
    return v.group(1) if v else ""


def _image_mime(image_bytes: bytes) -> str:
    """MIME type from magic bytes (BDRIS captchas are GIFs, NID are PNGs)."""
    if image_bytes[:6] in (b"GIF89a", b"GIF87a"):
        return "image/gif"
    if image_bytes[:2] == b"\xff\xd8":
        return "image/jpeg"
    return "image/png"


def _solve_math_captcha(text: Any) -> str:
    """Solve a maths captcha ("35 + 20 = ?" -> "55"), or "" if not maths.

    Only +, -, x/* and exact / are solved; anything else returns "" so
    the caller falls back to the raw OCR text. Both shapes BDRIS uses
    ("2+2=?" and bare "2+2") solve for + or -; U+2212 counts as minus.
    """
    if not text:
        return ""
    m = re.match(r"\s*(\d+)\s*([+\-\u2212x*\u00d7\u00f7/])\s*(\d+)\s*(?:=\s*\??)?\s*$", str(text))
    if not m:
        return ""
    a, op, b = int(m.group(1)), m.group(2), int(m.group(3))
    if op == "+":
        return str(a + b)
    if op in ("-", "\u2212"):
        return str(a - b)
    if op in ("x", "*", "\u00d7"):
        return str(a * b)
    if op in ("/", "\u00f7") and b != 0 and a % b == 0:
        return str(a // b)
    return ""


def _brn_date_slash(value: Any) -> str:
    """'03 May 2017' / '2008-01-04' / '03/05/2017' -> 'DD/MM/YYYY'."""
    value = (value or "").strip()
    for fmt in ("%d %B %Y", "%d %b %Y", "%Y-%m-%d", "%d/%m/%Y"):
        try:
            return datetime.strptime(value, fmt).strftime("%d/%m/%Y")
        except ValueError:
            continue
    return value


def _multipart_body(fields: Dict[str, str]) -> Tuple[str, bytes]:
    """Build a multipart/form-data body (boundary, bytes)."""
    boundary = uuid.uuid4().hex
    parts = b""
    for key, value in fields.items():
        parts += (
            '--%s\r\nContent-Disposition: form-data; name="%s"\r\n\r\n%s\r\n'
            % (boundary, key, value)
        ).encode("utf-8")
    parts += ("--%s--\r\n" % boundary).encode()
    return boundary, parts


class _BrnResultParser(HTMLParser):
    """Collect table-hover tables, text-danger errors and the office line
    from a BDRIS Search result page."""

    def __init__(self):
        super().__init__()
        self.tables = []  # each table: list of rows; each row: list of cell texts
        self.danger_texts = []
        self.no_record = False
        self.office_em = ""
        self._table = None
        self._row = None
        self._cell = None
        self._danger = None
        self._info_em = False
        self._in_info_p = False

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        cls = a.get("class", "")
        if tag == "table" and "table-hover" in cls:
            self._table = []
            self.tables.append(self._table)
        elif tag == "tr" and self._table is not None:
            self._row = []
            self._table.append(self._row)
        elif tag == "td" and self._row is not None:
            self._cell = ""
        elif tag == "p" and "text-danger" in cls:
            self._danger = ""
        elif tag == "em" and getattr(self, "_in_info_p", False):
            self._info_em = True
        elif tag == "p" and "small" in cls and "info" in cls:
            self._in_info_p = True

    def handle_endtag(self, tag):
        if tag == "table":
            self._table = None
        elif tag == "tr":
            self._row = None
        elif tag == "td" and self._cell is not None:
            self._row.append(self._cell.strip())
            self._cell = None
        elif tag == "p" and self._danger is not None:
            if self._danger.strip():
                self.danger_texts.append(self._danger.strip())
            self._danger = None
        elif tag == "p" and getattr(self, "_in_info_p", False):
            self._in_info_p = False
        elif tag == "em" and self._info_em:
            self._info_em = False

    def handle_data(self, data):
        if self._cell is not None:
            self._cell += data
        if self._danger is not None:
            self._danger += data
        if self._info_em:
            self.office_em += data
        if "No Record Found" in data:
            self.no_record = True


def _brn_fetch_home_and_captcha() -> Tuple[str, str, bytes, http.cookiejar.CookieJar]:
    jar = http.cookiejar.CookieJar()
    page = _open(BRN_BASE + "/", _brn_headers(), jar).decode("utf-8", "ignore")
    token = _input_value(page, "__RequestVerificationToken")
    captcha_de = _input_value(page, "CaptchaDeText")
    img_m = re.search(r'<img[^>]*id="CaptchaImage"[^>]*>', page)
    img_src = None
    if img_m:
        src_m = re.search(r'src="([^"]+)"', img_m.group(0))
        img_src = src_m.group(1) if src_m else None
    if token is None or captcha_de is None or not img_src:
        raise ValueError("Failed to parse BDRIS tokens")
    img_url = img_src if img_src.startswith("http") else BRN_BASE + img_src
    image = _open(img_url, _brn_headers(), jar)
    return token, captcha_de, image, jar


def _brn_post_search(
    jar: http.cookiejar.CookieJar, token: str, captcha_de: str, req: Dict[str, Any]
) -> str:
    try:
        day = int(req["day"])
        month = int(req["month"])
        year = int(req["year"])
    except (TypeError, ValueError):
        raise ValueError("day/month/year must be numbers")
    birth_date = "%04d-%02d-%02d" % (year, month, day)
    boundary, multipart = _multipart_body(
        {
            "__RequestVerificationToken": token,
            "UBRN": str(req["brn"]).strip(),
            "BirthDate": birth_date,
            "CaptchaDeText": captcha_de,
            "CaptchaInputText": str(req["captcha"]).strip(),
        }
    )
    headers = _brn_headers()
    headers["Content-Type"] = "multipart/form-data; boundary=" + boundary
    return _open(
        BRN_BASE + "/UBRNVerification/Search", headers, jar, data=multipart, method="POST"
    ).decode("utf-8", "ignore")


def _brn_parse_result(html: str) -> Dict[str, Any]:
    """Parse a BDRIS Search result page -> {"status": ..., ...}.

    Same shape as the dummy proxy (and app_0_ob16.py): SUCCESS with
    the record's data (incl. Bangla names for the panel's exact name
    check), or FAILED with an error string.
    """
    parser = _BrnResultParser()
    parser.feed(html)
    if len(parser.tables) < 2:
        if parser.danger_texts:
            message = parser.danger_texts[0]
        elif parser.no_record:
            message = "No Record Found"
        else:
            message = "Record not found or wrong Captcha answer."
        return {"status": "FAILED", "error": message}

    try:
        t1 = parser.tables[0]
        t2 = parser.tables[1]
        t1_vals_1 = t1[2]
        t1_vals_2 = t1[4]

        def row_pair(row_idx):
            row = t2[row_idx]
            return row[1], row[3]

        reg_date = _brn_date_slash(t1_vals_1[0])
        reg_office = t1_vals_1[1].title()
        issuance_date = _brn_date_slash(t1_vals_1[2])
        if "0001" in issuance_date:
            issuance_date = datetime.now().strftime("%d/%m/%Y")
        dob_parsed = _brn_date_slash(t1_vals_2[0])
        brn_parsed = t1_vals_2[1]
        sex_parsed = t1_vals_2[2].title()

        name_bn, name_en = row_pair(0)
        pob_bn, pob_en = row_pair(1)
        mother_bn, mother_en = row_pair(2)
        mother_nat_bn, mother_nat_en = row_pair(3)
        father_bn, father_en = row_pair(4)
        father_nat_bn, father_nat_en = row_pair(5)
    except (IndexError, AttributeError):
        return {
            "status": "FAILED",
            "error": "Unexpected result page shape from BDRIS.",
        }

    address2 = parser.office_em.strip().rstrip(".").title()
    data = {
        "brn": brn_parsed,
        "dor": reg_date,
        "doi": issuance_date,
        "dob": dob_parsed,
        "sex": sex_parsed if sex_parsed in ("Male", "Female") else "Male",
        "address1": reg_office,
        "address2": address2,
        "name_bangla": name_bn,
        "name_english": name_en.title(),
        "pob_bangla": (
            "%s, বাংলাদেশ" % pob_bn
            if pob_bn and "বাংলাদেশ" not in pob_bn
            else pob_bn
        ),
        "pob_english": (
            "%s, Bangladesh" % pob_en.title()
            if pob_en and "bangladesh" not in pob_en.lower()
            else pob_en.title()
        ),
        "mother_bangla": mother_bn,
        "mother_english": mother_en.title(),
        "mother_n_bangla": mother_nat_bn or "বাংলাদেশী",
        "mother_n_english": mother_nat_en.title() or "Bangladeshi",
        "father_bangla": father_bn,
        "father_english": father_en.title(),
        "father_n_bangla": father_nat_bn or "বাংলাদেশী",
        "father_n_english": father_nat_en.title() or "Bangladeshi",
    }
    return {"status": "SUCCESS", "data": data}


async def brn_start() -> Tuple[int, Dict[str, Any]]:
    """Fetch BDRIS tokens + captcha; returns (status, payload)."""
    if _session_secret() is None:
        return (
            500,
            {
                "ok": False,
                "error": "identity check not configured (IDENTITY_SESSION_SECRET or APP_PASSWORD)",
                "code": "not_configured",
            },
        )
    try:
        token, captcha_de, image, jar = await asyncio.to_thread(
            _brn_fetch_home_and_captcha
        )
    except Exception as exc:
        return (
            502,
            {
                "ok": False,
                "error": "BDRIS site unreachable: %s" % exc,
                "code": "brn_unreachable",
            },
        )

    # (v4.9.116) Start returns the session + image at once — the OCR
    # read is a separate /guess call (see nid_start). The image +
    # mime ride inside the signed blob so /guess can OCR it.
    mime = _image_mime(image)
    blob = _sign_session(
        {
            "kind": "brn",
            "exp": time.time() + SESSION_TTL,
            "token": token,
            "captcha_de": captcha_de,
            "cookies": _cookies_to_list(jar),
            "image_b64": base64.b64encode(image).decode(),
            "mime": mime,
        }
    )
    if blob is None:
        return (
            500,
            {"ok": False, "error": "identity check not configured", "code": "not_configured"},
        )
    return (
        200,
        {
            "ok": True,
            "session_id": blob,
            "captcha_image": "data:%s;base64,%s"
            % (mime, base64.b64encode(image).decode()),
        },
    )


async def brn_guess(body: Any) -> Tuple[int, Dict[str, Any]]:
    """OCR the BDRIS maths captcha for a signed session blob.

    Does NOT consume the session (validate does that). The captcha
    is a maths problem, so the guess sent back is the SOLVED answer
    (e.g. "55"), with the raw question kept as captcha_question.
    OCR failure must not fail the call: guess "" + ocr_ok false,
    ocr_error says why. A blob without an embedded image (from
    before v4.9.116) is a bad session.
    """
    req, err = _check_validate_body(body, ())
    if err is not None:
        return err
    sess = _verify_session(req.get("session_id"), "brn")
    if sess is None or not sess.get("image_b64"):
        return (
            400,
            {"ok": False, "error": "session expired", "code": "bad_session"},
        )
    try:
        image = base64.b64decode(sess["image_b64"])
    except Exception:
        return (
            400,
            {"ok": False, "error": "session expired", "code": "bad_session"},
        )
    raw, ocr_err = await _ocr_captcha(image, sess.get("mime") or "image/gif", label="brn")
    solved = _solve_math_captcha(raw)
    return (
        200,
        {
            "ok": True,
            "captcha_guess": solved if solved else raw,
            "captcha_question": raw,
            "ocr_ok": bool(solved if solved else raw),
            "ocr_error": ocr_err,
        },
    )


async def brn_validate(body: Any) -> Tuple[int, Dict[str, Any]]:
    """Validate BRN+DOB+captcha against the signed session blob.

    Same stateless note as nid_validate: the blob is NOT consumed and
    stays usable until its 10-minute expiry. Returns (status, payload)
    with result {status: "SUCCESS", data: {...}} or {status: "FAILED",
    error: "..."}.
    """
    req, err = _check_validate_body(body, ("brn", "day", "month", "year", "captcha"))
    if err is not None:
        return err
    sess = _verify_session(req.get("session_id"), "brn")
    if sess is None:
        return (400, {"ok": False, "error": "session expired", "code": "bad_session"})
    jar = _cookies_from_list(sess.get("cookies"))
    try:
        html = await asyncio.to_thread(
            _brn_post_search, jar, sess.get("token") or "", sess.get("captcha_de") or "", req
        )
    except ValueError as exc:
        return (400, {"ok": False, "error": str(exc), "code": "bad_request"})
    except Exception as exc:
        return (
            502,
            {
                "ok": False,
                "error": "BDRIS site unreachable: %s" % exc,
                "code": "brn_unreachable",
            },
        )
    return (200, {"ok": True, "result": _brn_parse_result(html)})
