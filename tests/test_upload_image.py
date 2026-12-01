#!/usr/bin/env python3
"""Tests for the image-upload path in api/gemini_service.py.

Regression tests for the 2026-12-02 photo hang: image-bearing
/api/generate calls 504'd after ~67s because _upload_image_sync
returned whatever the upload endpoint answered with a 200 status —
including an error page — as a file reference, and StreamGenerate
then hung on the dangling ref. Two pins:

1. A returned ref must start with "/" (a real content-push ref).
   Anything else is UPLOAD_FAILED, raised fast instead of hanging
   StreamGenerate for 3 x 20s retries.
2. The upload must bind to the session's account slot: the start
   call carries ?authuser=<auth_user> (when the slot is set and !=
   "0") and an X-Goog-AuthUser header, so the file lands on the
   same account the StreamGenerate session runs under.

All network I/O is faked by patching _https_request_sync; no
internet and no Gemini call are needed.

Run offline:  python3 tests/test_upload_image.py
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from api.gemini_service import (  # noqa: E402
    UPLOAD_ENDPOINT_PRIMARY,
    GenerationServiceError,
    _upload_image_sync,
)

UPLOAD_URL = "https://content-push.googleapis.com/upload/xyz-session"


class FakeUploadTransport:
    """Fake _https_request_sync: start -> upload URL, finalize/multipart -> canned body."""

    def __init__(self, finalize_body="/upload/abc123", multipart_body="/upload/def456",
                 start_status=200):
        self.finalize_body = finalize_body
        self.multipart_body = multipart_body
        self.start_status = start_status
        self.calls = []

    def __call__(self, url, method, jar, headers=None, body=None, timeout=None):
        self.calls.append(
            {"url": url, "method": method, "headers": dict(headers or {}), "body": body}
        )
        if url == UPLOAD_ENDPOINT_PRIMARY and body and b"File name:" in bytes(body):
            # Resumable start call.
            return (
                self.start_status,
                [("x-goog-upload-url", UPLOAD_URL)],
                "",
                None,
            )
        if url == UPLOAD_URL:
            # Resumable finalize call.
            return 200, [], self.finalize_body, None
        # Multipart fallback call.
        return 200, [], self.multipart_body, None


class UploadImageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.file_path = Path(self.tmp.name) / "test.jpg"
        self.file_path.write_bytes(b"\xff\xd8\xff\xe0fake-jpeg-bytes")

    def _run(self, ctx, transport):
        with mock.patch(
            "api.gemini_service._https_request_sync", side_effect=transport
        ), mock.patch("api.gemini_service.time.sleep"):
            return _upload_image_sync(ctx, self.file_path)

    def test_valid_ref_returned(self):
        transport = FakeUploadTransport()
        ref, name, mime = self._run({"cookies": {}}, transport)
        self.assertEqual(ref, "/upload/abc123")
        self.assertEqual(name, "test.jpg")
        self.assertEqual(mime, "image/jpeg")

    def test_non_slash_ref_from_finalize_is_rejected(self):
        # A 200 error page from content-push must NOT become a ref.
        transport = FakeUploadTransport(
            finalize_body="<html>error page</html>", multipart_body="also garbage"
        )
        with self.assertRaises(GenerationServiceError) as cm:
            self._run({"cookies": {}}, transport)
        self.assertEqual(cm.exception.code, "UPLOAD_FAILED")
        self.assertEqual(cm.exception.status_code, 502)

    def test_multipart_ref_must_start_with_slash(self):
        # Resumable start fails fast (400), multipart answers garbage.
        transport = FakeUploadTransport(multipart_body="not-a-ref", start_status=400)
        with self.assertRaises(GenerationServiceError) as cm:
            self._run({"cookies": {}}, transport)
        self.assertEqual(cm.exception.code, "UPLOAD_FAILED")

    def test_authuser_bound_to_session_slot(self):
        transport = FakeUploadTransport()
        self._run({"cookies": {}, "auth_user": "2"}, transport)
        start_call = transport.calls[0]
        self.assertIn("?authuser=2", start_call["url"])
        self.assertEqual(start_call["headers"].get("X-Goog-AuthUser"), "2")
        # The header also flows into the finalize call.
        finalize_call = transport.calls[1]
        self.assertEqual(finalize_call["headers"].get("X-Goog-AuthUser"), "2")

    def test_authuser_zero_sends_no_param(self):
        transport = FakeUploadTransport()
        self._run({"cookies": {}, "auth_user": "0"}, transport)
        start_call = transport.calls[0]
        self.assertNotIn("authuser", start_call["url"])
        self.assertEqual(start_call["headers"].get("X-Goog-AuthUser"), "0")

    def test_authuser_missing_sends_no_param(self):
        transport = FakeUploadTransport()
        self._run({"cookies": {}}, transport)
        start_call = transport.calls[0]
        self.assertNotIn("authuser", start_call["url"])
        self.assertEqual(start_call["headers"].get("X-Goog-AuthUser"), "0")


if __name__ == "__main__":
    unittest.main(verbosity=2)
