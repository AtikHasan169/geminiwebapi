#!/usr/bin/env python3
"""Tests for the /api/nid/* and /api/brn/* identity-check endpoints.

Mirrors the dummy site's tests/nid_proxy_test.py (13 checks) and
tests/brn_proxy_test.py (14 checks), driving the REAL FastAPI app
(TestClient) against tiny fake NID/BDRIS sites, so no internet, no
real NID/BRN and no Gemini call are needed. OCR is faked by patching
identity_check.run_stateless_generate.

One deliberate difference from the dummy: sessions are stateless
HMAC-signed blobs, not server-side records, so a blob is NOT
consumed by validate — it stays usable until its 10-minute expiry
(NID test_10 / BRN test_13 pin this instead of the dummy's
"consumes session" check).

Run offline:  python3 tests/test_identity_check.py
"""
import asyncio
import base64
import json
import os
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

os.environ["IDENTITY_SESSION_SECRET"] = "test-identity-secret"

from api import identity_check  # noqa: E402
from api.index import app  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ"
    "AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
GIF_1X1 = base64.b64decode(
    "R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw=="
)

CLAIM_HTML = (
    '<html><head><meta name="_csrf" content="test-csrf-123">'
    "</head><body>claim</body></html>"
)

PARTIAL_HTML = """<html><body><form>
<input type="hidden" name="token" id="token" value="abc123">
<input type="text" name="mobile" id="mobile" value="">
<select name="district" id="district"></select>
<textarea name="address" id="address"></textarea>
</form></body></html>"""

HOME_HTML = """<html><body><form>
<input type="hidden" name="__RequestVerificationToken" value="test-brn-token">
<input type="hidden" name="CaptchaDeText" value="test-captcha-de">
<img id="CaptchaImage" src="/DefaultCaptcha/Generate?t=abc123">
</form></body></html>"""

SUCCESS_HTML = """<html><body>
<table class="table table-hover">
<tr><th>Registration Date</th><th>Registration Office</th><th>Date of Issuance</th></tr>
<tr><td colspan="3">-</td></tr>
<tr><td>03 May 2017</td><td>Union Parishad</td><td>05 May 2017</td></tr>
<tr><td colspan="3">-</td></tr>
<tr><td>15 Jan 1990</td><td>20001234567890123</td><td>Female</td></tr>
</table>
<table class="table table-hover">
<tr><td>Name</td><td>ডেমো খাতুন</td><td>Name (EN)</td><td>Demo Khatun</td></tr>
<tr><td>Place of Birth</td><td>কুষ্টিয়া</td><td>Place of Birth (EN)</td><td>Kushtia</td></tr>
<tr><td>Mother</td><td>মা খাতুন</td><td>Mother (EN)</td><td>Ma Khatun</td></tr>
<tr><td>Mother Nationality</td><td>বাংলাদেশী</td><td>Mother Nationality (EN)</td><td>Bangladeshi</td></tr>
<tr><td>Father</td><td>বাবা উদ্দিন</td><td>Father (EN)</td><td>Baba Uddin</td></tr>
<tr><td>Father Nationality</td><td>বাংলাদেশী</td><td>Father Nationality (EN)</td><td>Bangladeshi</td></tr>
</table>
<p class="small info"><em>Union Parishad, Kushtia Sadar.</em></p>
</body></html>"""

NOT_FOUND_HTML = """<html><body><h1>Search - Birth and Death Verification</h1>
<p>No Record Found</p></body></html>"""

DANGER_HTML = """<html><body><p class="text-danger">The Captcha is not valid.</p>
</body></html>"""

BAD_SHAPE_HTML = """<html><body>
<table class="table table-hover"><tr><td>only</td></tr></table>
<table class="table table-hover"><tr><td>two rows</td></tr></table>
</body></html>"""


def _parse_multipart(body, content_type):
    """Tiny multipart parser for the fake server's assertions."""
    import re

    m = re.search(r"boundary=([^;]+)", content_type or "")
    if not m:
        return {}
    boundary = m.group(1).strip().strip('"')
    out = {}
    for part in body.split(("--" + boundary).encode()):
        if b"\r\n\r\n" not in part:
            continue
        head, payload = part.split(b"\r\n\r\n", 1)
        if payload.endswith(b"\r\n"):
            payload = payload[:-2]
        name_m = re.search(rb'name="([^"]+)"', head)
        if name_m:
            out[name_m.group(1).decode()] = payload.decode("utf-8", "ignore")
    return out


# ---------------------------------------------------------------------------
# Fake government sites
# ---------------------------------------------------------------------------


class FakeNIDHandler(BaseHTTPRequestHandler):
    VALIDATE_MODE = "success"  # "success" | "failure"
    last_validate_csrf = None
    last_validate_cookie = None
    last_validate_form = None

    def log_message(self, *args):
        pass

    def _send(self, status, body, ctype="application/json"):
        if isinstance(body, dict):
            body = json.dumps(body)
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/nid-pub/claim-account/verify-otp"):
            self._send(200, PARTIAL_HTML, "text/html")
        elif self.path.startswith("/nid-pub/claim-account"):
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Set-Cookie", "fake-session=xyz; Path=/")
            data = CLAIM_HTML.encode()
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif self.path.startswith("/nid-pub/captcha/"):
            self._send(200, PNG_1X1, "image/png")
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        if self.path.startswith("/nid-pub/claim-account/validate"):
            FakeNIDHandler.last_validate_csrf = self.headers.get("X-CSRF-TOKEN")
            FakeNIDHandler.last_validate_cookie = self.headers.get("Cookie")
            FakeNIDHandler.last_validate_form = body.decode("utf-8", "ignore")
            if FakeNIDHandler.VALIDATE_MODE == "failure":
                self._send(
                    200,
                    {"status": "FAILURE", "error": {"message": "Invalid captcha"}},
                )
            else:
                self._send(
                    200,
                    {
                        "status": "SUCCESS",
                        "success": {"template": "/claim-account/verify-otp"},
                    },
                )
        else:
            self._send(404, {"error": "not found"})


class FakeBDRISHandler(BaseHTTPRequestHandler):
    OCR_TEXT = "35+20=?"  # what the fake OCR "reads" (set by the tests)
    SEARCH_MODE = "success"  # "success" | "not_found" | "danger" | "bad_shape"
    last_search_fields = None
    last_search_cookie = None

    def log_message(self, *args):
        pass

    def _send(self, status, body, ctype="application/json"):
        if isinstance(body, dict):
            body = json.dumps(body)
        data = body if isinstance(body, bytes) else body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/DefaultCaptcha/Generate"):
            self._send(200, GIF_1X1, "image/gif")
        elif self.path == "/":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Set-Cookie", "fake-brn-session=abc; Path=/")
            data = HOME_HTML.encode()
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""
        if self.path.startswith("/UBRNVerification/Search"):
            FakeBDRISHandler.last_search_fields = _parse_multipart(
                body, self.headers.get("Content-Type")
            )
            FakeBDRISHandler.last_search_cookie = self.headers.get("Cookie")
            mode = FakeBDRISHandler.SEARCH_MODE
            if mode == "success":
                self._send(200, SUCCESS_HTML, "text/html")
            elif mode == "danger":
                self._send(200, DANGER_HTML, "text/html")
            elif mode == "bad_shape":
                self._send(200, BAD_SHAPE_HTML, "text/html")
            else:
                self._send(200, NOT_FOUND_HTML, "text/html")
        else:
            self._send(404, {"error": "not found"})


# ---------------------------------------------------------------------------
# Shared fake-OCR + usage stubs
# ---------------------------------------------------------------------------


class FakeOCR:
    """Stand-in for identity_check.run_stateless_generate."""

    def __init__(self, text='{"captcha": "AB12"}', fail_times=0, sleep_s=0.0):
        self.text = text
        self.fail_times = fail_times
        self.sleep_s = sleep_s
        self.calls = 0
        self.last_file_bytes = None

    async def __call__(self, *args, **kwargs):
        self.calls += 1
        file_paths = args[1] if len(args) > 1 else kwargs.get("file_paths", [])
        if file_paths:
            with open(str(file_paths[0]), "rb") as f:
                self.last_file_bytes = f.read()
        if self.sleep_s:
            await asyncio.sleep(self.sleep_s)
        if self.calls <= self.fail_times:
            raise identity_check.GenerationServiceError("ocr down", status_code=500)
        return {"text": self.text, "thoughts": "", "model": "gemini-2.5-flash"}


class UsageStub:
    """Stand-in for the cookie_store usage functions."""

    def __init__(self, allow=True):
        self.allow = allow
        self.check_calls = 0
        self.record_calls = 0

    def check(self, model_id, est=0):
        self.check_calls += 1
        if self.allow:
            return True, None, {}
        return False, {"message": "quota exhausted"}, {}

    def record(self, model_id, prompt_tokens, completion_tokens, reasoning_tokens=0):
        self.record_calls += 1
        return {}


class IdentityTestBase(unittest.TestCase):
    client = TestClient(app)

    def setUp(self):
        self.usage = UsageStub(allow=True)
        self.ocr = FakeOCR()
        self._patches = [
            mock.patch.object(
                identity_check, "run_stateless_generate", self.ocr
            ),
            mock.patch.object(
                identity_check, "check_and_reserve_usage", self.usage.check
            ),
            mock.patch.object(
                identity_check, "record_completed_usage", self.usage.record
            ),
        ]
        for p in self._patches:
            p.start()

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()


# ---------------------------------------------------------------------------
# NID (mirrors dummy tests/nid_proxy_test.py)
# ---------------------------------------------------------------------------


class NIDTest(IdentityTestBase):
    @classmethod
    def setUpClass(cls):
        cls.fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeNIDHandler)
        cls.fake_port = cls.fake.server_address[1]
        threading.Thread(target=cls.fake.serve_forever, daemon=True).start()
        cls._old_base = identity_check.NID_BASE
        identity_check.NID_BASE = "http://127.0.0.1:%d" % cls.fake_port

    @classmethod
    def tearDownClass(cls):
        identity_check.NID_BASE = cls._old_base
        cls.fake.shutdown()
        cls.fake.server_close()

    def setUp(self):
        super().setUp()
        FakeNIDHandler.VALIDATE_MODE = "success"

    def start_session(self):
        resp = self.client.post("/api/nid/start")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertTrue(resp.json()["ok"], resp.text)
        return resp.json()

    def test_01_health(self):
        resp = self.client.get("/api/nid/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True})

    def test_02_start_returns_captcha_only_no_ocr_wait(self):
        # (v4.9.116) Start returns the session + image at once and does
        # NOT wait for OCR: no guess fields at all, and no OCR or usage
        # call happens at start.
        payload = self.start_session()
        self.assertIn("session_id", payload)
        self.assertTrue(payload["captcha_image"].startswith("data:image/png;base64,"))
        image = base64.b64decode(payload["captcha_image"].split(",", 1)[1])
        self.assertEqual(image, PNG_1X1)
        self.assertNotIn("captcha_guess", payload)
        self.assertNotIn("ocr_ok", payload)
        self.assertEqual(self.ocr.calls, 0)
        self.assertEqual(self.usage.check_calls, 0)

    def test_03_guess_returns_ocr_reading(self):
        payload = self.start_session()
        resp = self.client.post(
            "/api/nid/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["captcha_guess"], "AB12")
        self.assertTrue(out["ocr_ok"])
        # The OCR call was counted through the usage system.
        self.assertEqual(self.usage.check_calls, 1)
        self.assertEqual(self.usage.record_calls, 1)
        self.assertEqual(self.ocr.calls, 1)
        # The captcha file handed to OCR was the PNG from the NID site.
        self.assertEqual(self.ocr.last_file_bytes, PNG_1X1)

    def test_04_guess_unknown_session_fails(self):
        resp = self.client.post("/api/nid/guess", json={"session_id": "nope"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_session")

    def test_05_guess_ocr_failing_still_returns_image(self):
        self.ocr.fail_times = 99
        payload = self.start_session()
        self.assertTrue(payload["captcha_image"].startswith("data:image/png;base64,"))
        resp = self.client.post(
            "/api/nid/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["captcha_guess"], "")
        self.assertFalse(out["ocr_ok"])
        self.assertEqual(out["ocr_error"], "failed")

    def test_06_validate_success_returns_json_and_fields(self):
        payload = self.start_session()
        resp = self.client.post(
            "/api/nid/validate",
            json={
                "session_id": payload["session_id"],
                "nid": "1234567890",
                "day": "01",
                "month": "01",
                "year": "1990",
                "captcha": "AB12",
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(
            out["result"],
            {"status": "SUCCESS", "success": {"template": "/claim-account/verify-otp"}},
        )
        self.assertEqual(
            out["fields"],
            [
                {"tag": "input", "name": "token", "id": "token",
                 "type": "hidden", "value": "abc123"},
                {"tag": "input", "name": "mobile", "id": "mobile",
                 "type": "text", "value": ""},
                {"tag": "select", "name": "district", "id": "district",
                 "type": None, "value": None},
                {"tag": "textarea", "name": "address", "id": "address",
                 "type": None, "value": None},
            ],
        )
        # The proxy forwarded the CSRF token, the session cookie, and the
        # form fields to the NID site.
        self.assertEqual(FakeNIDHandler.last_validate_csrf, "test-csrf-123")
        self.assertIn("fake-session=xyz", FakeNIDHandler.last_validate_cookie or "")
        form = FakeNIDHandler.last_validate_form or ""
        for pair in ("nid=1234567890", "day=01", "month=01",
                     "year=1990", "captcha=AB12"):
            self.assertIn(pair, form)

    def test_07_validate_failure_has_no_fields(self):
        FakeNIDHandler.VALIDATE_MODE = "failure"
        try:
            payload = self.start_session()
            resp = self.client.post(
                "/api/nid/validate",
                json={
                    "session_id": payload["session_id"],
                    "nid": "1234567890",
                    "day": "01",
                    "month": "01",
                    "year": "1990",
                    "captcha": "WRONG",
                },
            )
        finally:
            FakeNIDHandler.VALIDATE_MODE = "success"
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["result"]["status"], "FAILURE")
        self.assertNotIn("fields", out)

    def test_08_validate_unknown_session(self):
        resp = self.client.post(
            "/api/nid/validate",
            json={
                "session_id": "does-not-exist",
                "nid": "1",
                "day": "01",
                "month": "01",
                "year": "1990",
                "captcha": "AB12",
            },
        )
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_session")
        self.assertFalse(resp.json()["ok"])

    def test_09_validate_expired_session(self):
        # A blob signed with a past expiry is rejected.
        blob = identity_check._sign_session(
            {"kind": "nid", "exp": time.time() - 700, "csrf": "x", "cookies": []}
        )
        resp = self.client.post(
            "/api/nid/validate",
            json={
                "session_id": blob,
                "nid": "1",
                "day": "01",
                "month": "01",
                "year": "1990",
                "captcha": "AB12",
            },
        )
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_session")

    def test_10_validate_blob_reusable_within_window(self):
        # Stateless difference from the dummy (whose in-memory session
        # was consumed): the signed blob stays usable until its
        # 10-minute expiry. The NID site itself rejects a reused
        # captcha, so a replay surfaces as a normal FAILURE there.
        payload = self.start_session()
        body = {
            "session_id": payload["session_id"],
            "nid": "1234567890",
            "day": "01",
            "month": "01",
            "year": "1990",
            "captcha": "AB12",
        }
        resp = self.client.post("/api/nid/validate", json=body)
        self.assertEqual(resp.status_code, 200, resp.text)
        resp = self.client.post("/api/nid/validate", json=body)
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertTrue(resp.json()["ok"])

    def test_11_validate_nid_site_down(self):
        payload = self.start_session()
        old_base = identity_check.NID_BASE
        identity_check.NID_BASE = "http://127.0.0.1:1"  # closed port
        try:
            resp = self.client.post(
                "/api/nid/validate",
                json={
                    "session_id": payload["session_id"],
                    "nid": "1234567890",
                    "day": "01",
                    "month": "01",
                    "year": "1990",
                    "captcha": "AB12",
                },
            )
        finally:
            identity_check.NID_BASE = old_base
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(resp.json()["code"], "nid_unreachable")
        self.assertFalse(resp.json()["ok"])

    def test_12_ocr_stall_gives_up_at_timeout(self):
        # A stalled OCR endpoint used to hold a start for minutes; the
        # OCR call gives up at OCR_TIMEOUT_S and returns ("", "timeout").
        # (v4.9.116) The stall now holds only the /guess call, never
        # start. A slow stall is NOT retried — the first attempt already
        # ate the timeout — so the bound holds even with the retry in
        # place.
        self.ocr.sleep_s = 2.0
        old_timeout = identity_check.OCR_TIMEOUT_S
        identity_check.OCR_TIMEOUT_S = 0.5
        try:
            payload = self.start_session()
            t0 = time.time()
            resp = self.client.post(
                "/api/nid/guess", json={"session_id": payload["session_id"]}
            )
            dt = time.time() - t0
        finally:
            identity_check.OCR_TIMEOUT_S = old_timeout
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertEqual(out["captcha_guess"], "")
        self.assertEqual(out["ocr_error"], "timeout")
        self.assertFalse(out["ocr_ok"])
        self.assertLess(dt, 3, "stalled OCR took %.2fs" % dt)

    def test_13_ocr_fast_retry_and_quota(self):
        # A fast failure is retried once — the OCR service sometimes
        # drops the first call and answers the second.
        self.ocr.fail_times = 1
        payload = self.start_session()
        resp = self.client.post(
            "/api/nid/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["captcha_guess"], "AB12")
        self.assertEqual(self.ocr.calls, 2, "fast OCR failure was not retried")

        # A refused usage reservation only skips the guess: start still
        # returns the image so the user can type the captcha by hand.
        self.usage.allow = False
        payload = self.start_session()
        self.assertTrue(payload["captcha_image"].startswith("data:image/png;base64,"))
        resp = self.client.post(
            "/api/nid/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["captcha_guess"], "")
        self.assertFalse(resp.json()["ocr_ok"])

# ---------------------------------------------------------------------------
# BRN (mirrors dummy tests/brn_proxy_test.py)
# ---------------------------------------------------------------------------


class BRNTest(IdentityTestBase):
    @classmethod
    def setUpClass(cls):
        cls.fake = ThreadingHTTPServer(("127.0.0.1", 0), FakeBDRISHandler)
        cls.fake_port = cls.fake.server_address[1]
        threading.Thread(target=cls.fake.serve_forever, daemon=True).start()
        cls._old_base = identity_check.BRN_BASE
        identity_check.BRN_BASE = "http://127.0.0.1:%d" % cls.fake_port

    @classmethod
    def tearDownClass(cls):
        identity_check.BRN_BASE = cls._old_base
        cls.fake.shutdown()
        cls.fake.server_close()

    def setUp(self):
        super().setUp()
        FakeBDRISHandler.SEARCH_MODE = "success"
        self.ocr.text = '{"captcha": "35+20=?"}'

    def start_session(self):
        resp = self.client.post("/api/brn/start")
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertTrue(resp.json()["ok"], resp.text)
        return resp.json()

    def validate_body(self, session_id, captcha="55"):
        return {
            "session_id": session_id,
            "brn": "20001234567890123",
            "day": "15",
            "month": "01",
            "year": "1990",
            "captcha": captcha,
        }

    def test_01_health(self):
        resp = self.client.get("/api/brn/health")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json(), {"ok": True})

    def test_02_start_returns_gif_only_no_ocr_wait(self):
        # (v4.9.116) Start returns the session + image at once and does
        # NOT wait for OCR: no guess fields at all, and no OCR call
        # happens at start.
        payload = self.start_session()
        self.assertIn("session_id", payload)
        self.assertTrue(payload["captcha_image"].startswith("data:image/gif;base64,"))
        image = base64.b64decode(payload["captcha_image"].split(",", 1)[1])
        self.assertEqual(image, GIF_1X1)
        self.assertNotIn("captcha_guess", payload)
        self.assertNotIn("captcha_question", payload)
        self.assertNotIn("ocr_ok", payload)
        self.assertEqual(self.ocr.calls, 0)

    def test_03_guess_returns_solved_maths_answer(self):
        payload = self.start_session()
        resp = self.client.post(
            "/api/brn/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        # OCR read "35+20=?" — the guess is the SOLVED answer, and the
        # raw question is kept separately.
        self.assertEqual(out["captcha_guess"], "55")
        self.assertEqual(out["captcha_question"], "35+20=?")
        self.assertTrue(out["ocr_ok"])
        # The OCR call was counted, and the captcha file handed to OCR
        # was the GIF from BDRIS, not a PNG.
        self.assertEqual(self.usage.check_calls, 1)
        self.assertEqual(self.usage.record_calls, 1)
        self.assertEqual(self.ocr.last_file_bytes, GIF_1X1)

    def test_04_guess_unknown_session_fails(self):
        resp = self.client.post("/api/brn/guess", json={"session_id": "nope"})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_session")

    def test_05_guess_ocr_failing_still_returns_image(self):
        self.ocr.fail_times = 99
        payload = self.start_session()
        self.assertTrue(payload["captcha_image"].startswith("data:image/gif;base64,"))
        resp = self.client.post(
            "/api/brn/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["captcha_guess"], "")
        self.assertEqual(out["captcha_question"], "")
        self.assertFalse(out["ocr_ok"])

    def test_06_guess_non_maths_captcha_passes_raw_text(self):
        self.ocr.text = '{"captcha": "AB12"}'
        payload = self.start_session()
        resp = self.client.post(
            "/api/brn/guess", json={"session_id": payload["session_id"]}
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["captcha_guess"], "AB12")
        self.assertEqual(resp.json()["captcha_question"], "AB12")

    def test_07_validate_success_returns_parsed_record(self):
        payload = self.start_session()
        resp = self.client.post(
            "/api/brn/validate", json=self.validate_body(payload["session_id"])
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["result"]["status"], "SUCCESS")
        self.assertEqual(
            out["result"]["data"],
            {
                "brn": "20001234567890123",
                "dor": "03/05/2017",
                "doi": "05/05/2017",
                "dob": "15/01/1990",
                "sex": "Female",
                "address1": "Union Parishad",
                "address2": "Union Parishad, Kushtia Sadar",
                "name_bangla": "ডেমো খাতুন",
                "name_english": "Demo Khatun",
                "pob_bangla": "কুষ্টিয়া, বাংলাদেশ",
                "pob_english": "Kushtia, Bangladesh",
                "mother_bangla": "মা খাতুন",
                "mother_english": "Ma Khatun",
                "mother_n_bangla": "বাংলাদেশী",
                "mother_n_english": "Bangladeshi",
                "father_bangla": "বাবা উদ্দিন",
                "father_english": "Baba Uddin",
                "father_n_bangla": "বাংলাদেশী",
                "father_n_english": "Bangladeshi",
            },
        )
        # The proxy posted multipart with the token, the BRN, the DOB in
        # YYYY-MM-DD (the site rejects DD/MM/YYYY), and the solved
        # captcha answer — with the session cookie attached.
        fields = FakeBDRISHandler.last_search_fields or {}
        self.assertEqual(fields.get("__RequestVerificationToken"), "test-brn-token")
        self.assertEqual(fields.get("UBRN"), "20001234567890123")
        self.assertEqual(fields.get("BirthDate"), "1990-01-15")
        self.assertEqual(fields.get("CaptchaDeText"), "test-captcha-de")
        self.assertEqual(fields.get("CaptchaInputText"), "55")
        self.assertIn(
            "fake-brn-session=abc",
            FakeBDRISHandler.last_search_cookie or "",
        )

    def test_08_validate_not_found(self):
        FakeBDRISHandler.SEARCH_MODE = "not_found"
        try:
            payload = self.start_session()
            resp = self.client.post(
                "/api/brn/validate", json=self.validate_body(payload["session_id"])
            )
        finally:
            FakeBDRISHandler.SEARCH_MODE = "success"
        self.assertEqual(resp.status_code, 200, resp.text)
        out = resp.json()
        self.assertTrue(out["ok"])
        self.assertEqual(out["result"]["status"], "FAILED")
        self.assertEqual(out["result"]["error"], "No Record Found")

    def test_09_validate_danger_message_is_reported(self):
        FakeBDRISHandler.SEARCH_MODE = "danger"
        try:
            payload = self.start_session()
            resp = self.client.post(
                "/api/brn/validate", json=self.validate_body(payload["session_id"])
            )
        finally:
            FakeBDRISHandler.SEARCH_MODE = "success"
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["result"]["status"], "FAILED")
        self.assertEqual(resp.json()["result"]["error"], "The Captcha is not valid.")

    def test_10_validate_bad_shape_fails_cleanly(self):
        FakeBDRISHandler.SEARCH_MODE = "bad_shape"
        try:
            payload = self.start_session()
            resp = self.client.post(
                "/api/brn/validate", json=self.validate_body(payload["session_id"])
            )
        finally:
            FakeBDRISHandler.SEARCH_MODE = "success"
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["result"]["status"], "FAILED")
        self.assertIn("Unexpected result page shape", resp.json()["result"]["error"])

    def test_11_validate_unknown_session(self):
        resp = self.client.post(
            "/api/brn/validate", json=self.validate_body("does-not-exist")
        )
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_session")
        self.assertFalse(resp.json()["ok"])

    def test_12_validate_missing_field(self):
        payload = self.start_session()
        body = self.validate_body(payload["session_id"])
        del body["captcha"]
        resp = self.client.post("/api/brn/validate", json=body)
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_request")

    def test_13_validate_blob_reusable_within_window(self):
        # Stateless, like NID test_08: the signed blob is not consumed.
        payload = self.start_session()
        body = self.validate_body(payload["session_id"])
        resp = self.client.post("/api/brn/validate", json=body)
        self.assertEqual(resp.status_code, 200, resp.text)
        resp = self.client.post("/api/brn/validate", json=body)
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertTrue(resp.json()["ok"])

    def test_14_solve_math_captcha(self):
        solve = identity_check._solve_math_captcha
        self.assertEqual(solve("35+20=?"), "55")
        self.assertEqual(solve("74-6=?"), "68")
        self.assertEqual(solve("5x3=?"), "15")
        self.assertEqual(solve("10/2=?"), "5")
        self.assertEqual(solve("10/3=?"), "")
        self.assertEqual(solve("AB12"), "")
        self.assertEqual(solve(""), "")
        self.assertEqual(solve(None), "")
        # The bare shape — no "= ?" — solves too, for + or -.
        self.assertEqual(solve("2+2"), "4")
        self.assertEqual(solve("2+2="), "4")
        self.assertEqual(solve("35 + 20"), "55")
        self.assertEqual(solve("84-16"), "68")
        self.assertEqual(solve("84\u221216=?"), "68")


# ---------------------------------------------------------------------------
# Session blob + cookie round-trip (unit)
# ---------------------------------------------------------------------------


class SessionBlobTest(unittest.TestCase):
    def test_tampered_blob_rejected(self):
        blob = identity_check._sign_session(
            {"kind": "nid", "exp": time.time() + 600, "csrf": "x", "cookies": []}
        )
        self.assertIsNotNone(blob)
        body, _, sig = blob.partition(".")
        tampered = body[:-1] + ("A" if body[-1] != "A" else "B") + "." + sig
        self.assertIsNone(identity_check._verify_session(tampered, "nid"))
        # Untouched blob verifies.
        payload = identity_check._verify_session(blob, "nid")
        self.assertIsNotNone(payload)
        self.assertEqual(payload["csrf"], "x")

    def test_wrong_kind_rejected(self):
        blob = identity_check._sign_session(
            {"kind": "nid", "exp": time.time() + 600, "csrf": "x", "cookies": []}
        )
        self.assertIsNone(identity_check._verify_session(blob, "brn"))

    def test_expired_blob_rejected(self):
        blob = identity_check._sign_session(
            {"kind": "brn", "exp": time.time() - 1, "token": "t",
             "captcha_de": "d", "cookies": []}
        )
        self.assertIsNone(identity_check._verify_session(blob, "brn"))

    def test_cookie_round_trip(self):
        import http.cookiejar

        jar = http.cookiejar.CookieJar()
        jar.set_cookie(
            http.cookiejar.Cookie(
                version=0, name="sess", value="xyz", port=None,
                port_specified=False, domain="example.test",
                domain_specified=True, domain_initial_dot=False,
                path="/", path_specified=True, secure=False,
                expires=None, discard=True, comment=None,
                comment_url=None, rest={}, rfc2109=False,
            )
        )
        items = identity_check._cookies_to_list(jar)
        jar2 = identity_check._cookies_from_list(items)
        cookies = list(jar2)
        self.assertEqual(len(cookies), 1)
        self.assertEqual(cookies[0].name, "sess")
        self.assertEqual(cookies[0].value, "xyz")
        self.assertEqual(cookies[0].domain, "example.test")


if __name__ == "__main__":
    unittest.main(verbosity=2)
