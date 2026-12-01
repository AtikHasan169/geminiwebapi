#!/usr/bin/env python3
"""Tests for opt-in streaming on POST /api/generate (stream: true).

- Default (no "stream" flag) is unchanged: one JSON response.
- stream: true returns text/event-stream: delta events as the answer
  arrives, a final event with the same fields as the normal JSON
  response, then [DONE]. A failure mid-stream becomes an SSE error
  event, not a 500.
- Service-level: _snapshot_text extracts the latest answer from a
  partial StreamGenerate buffer; _stream_delta diffs snapshots;
  run_stateless_generate_stream yields deltas then done, and repairs
  invalid JSON for json_mode like the buffered path.

Run offline:  python3 tests/test_generate_stream.py
"""
import asyncio
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

os.environ["IDENTITY_SESSION_SECRET"] = "test-identity-secret"

from api import gemini_service  # noqa: E402
from api.gemini_service import (  # noqa: E402
    GenerationServiceError,
    _snapshot_text,
    _stream_delta,
    run_stateless_generate_stream,
)
from api.index import app  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


def _wire_buffer(texts):
    """Fake StreamGenerate wire bytes: )]}' + length-prefixed frames."""
    units = []
    for text in texts:
        inner = [None, None, None, None, [[None, [text]]]]
        part = [None, None, json.dumps(inner)]
        payload = json.dumps([part])
        units.append(str(len(payload)) + "\n" + payload)
    return ")]}'\n" + "".join(units)


async def _collect(agen):
    out = []
    async for ev in agen:
        out.append(ev)
    return out


class SnapshotTest(unittest.TestCase):
    def test_growing_text(self):
        # clean_response_text strips, so a trailing space never
        # survives a snapshot — the delta still carries it via the
        # longer snapshot.
        self.assertEqual(_snapshot_text(_wire_buffer(["Hello "])), "Hello")
        self.assertEqual(
            _snapshot_text(_wire_buffer(["Hello ", "Hello world"])), "Hello world"
        )

    def test_dict_field7(self):
        inner = {"7": ["Hello dict"]}
        part = [None, None, json.dumps(inner)]
        payload = json.dumps([part])
        buf = ")]}'\n" + str(len(payload)) + "\n" + payload
        self.assertEqual(_snapshot_text(buf), "Hello dict")

    def test_empty_buffer(self):
        self.assertEqual(_snapshot_text(""), "")


class DeltaTest(unittest.TestCase):
    def test_extension(self):
        self.assertEqual(
            _stream_delta("Hello ", "Hello world"), ("Hello world", "world", False)
        )

    def test_equal(self):
        self.assertEqual(_stream_delta("Hello", "Hello"), ("Hello", "", False))

    def test_stale(self):
        self.assertEqual(
            _stream_delta("Hello world", "Hello "), ("Hello world", "", False)
        )

    def test_restart(self):
        self.assertEqual(
            _stream_delta("Hello world", "Goodbye"), ("Goodbye", "Goodbye", True)
        )

    def test_empty_snapshot(self):
        self.assertEqual(_stream_delta("Hello", ""), ("Hello", "", False))


class StreamGenerateTest(unittest.TestCase):
    def test_deltas_then_done(self):
        def fake_execute(
            prompt,
            file_paths,
            requested_model,
            thinking_mode=None,
            extended_thinking=None,
            force_fresh_session=False,
            on_text=None,
        ):
            if on_text:
                on_text("Hello ")
                on_text("Hello world")
            return {
                "text": "Hello world",
                "thoughts": "",
                "model": "gemini-3.6-flash",
                "thinking_mode": "off",
                "thinking_enabled": False,
            }

        with mock.patch.object(
            gemini_service, "_execute_single_turn_sync", side_effect=fake_execute
        ):
            events = asyncio.run(
                _collect(
                    run_stateless_generate_stream("hi", [], "gemini-3.6-flash")
                )
            )
        self.assertEqual(
            events,
            [
                {"type": "delta", "text": "Hello "},
                {"type": "delta", "text": "world"},
                {
                    "type": "done",
                    "result": {
                        "text": "Hello world",
                        "thoughts": "",
                        "model": "gemini-3.6-flash",
                        "thinking_mode": "off",
                        "thinking_enabled": False,
                    },
                },
            ],
        )

    def test_json_mode_repairs_invalid_streamed_text(self):
        calls = []

        def fake_execute(
            prompt,
            file_paths,
            requested_model,
            thinking_mode=None,
            extended_thinking=None,
            force_fresh_session=False,
            on_text=None,
        ):
            calls.append(on_text is not None)
            if on_text is not None:
                on_text("not json")
                return {
                    "text": "not json",
                    "thoughts": "",
                    "model": "gemini-3.6-flash",
                    "thinking_mode": "off",
                    "thinking_enabled": False,
                }
            return {
                "text": '{"ok": true}',
                "thoughts": "",
                "model": "gemini-3.6-flash",
                "thinking_mode": "off",
                "thinking_enabled": False,
            }

        with mock.patch.object(
            gemini_service, "_execute_single_turn_sync", side_effect=fake_execute
        ):
            events = asyncio.run(
                _collect(
                    run_stateless_generate_stream(
                        "hi", [], "gemini-3.6-flash", json_mode=True
                    )
                )
            )
        self.assertEqual(events[-1]["type"], "done")
        self.assertEqual(events[-1]["result"]["text"], '{"ok": true}')
        self.assertEqual(calls, [True, False])  # stream once, repair once

    def test_error_propagates(self):
        def fake_execute(*args, **kwargs):
            raise GenerationServiceError("boom", status_code=502, code="X")

        with mock.patch.object(
            gemini_service, "_execute_single_turn_sync", side_effect=fake_execute
        ):
            with self.assertRaises(GenerationServiceError):
                asyncio.run(
                    _collect(
                        run_stateless_generate_stream("hi", [], "gemini-3.6-flash")
                    )
                )


class GenerateStreamApiTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def _usage_patches(self):
        return (
            mock.patch(
                "api.index.check_and_reserve_usage", return_value=(True, None, {})
            ),
            mock.patch("api.index.record_completed_usage", return_value={}),
        )

    def test_stream_true_returns_sse(self):
        done_result = {
            "text": "Hello world",
            "thoughts": "",
            "model": "gemini-3.6-flash",
            "thinking_mode": "off",
            "thinking_enabled": False,
        }

        async def fake_stream(*args, **kwargs):
            yield {"type": "delta", "text": "Hello "}
            yield {"type": "delta", "text": "world"}
            yield {"type": "done", "result": done_result}

        reserve, record = self._usage_patches()
        with reserve, record, mock.patch(
            "api.index.run_stateless_generate_stream", return_value=fake_stream()
        ) as mock_stream, mock.patch(
            "api.index.run_stateless_generate"
        ) as mock_buffered:
            resp = self.client.post("/api/generate", json={"prompt": "hi", "stream": True})
        self.assertEqual(resp.status_code, 200)
        self.assertIn("text/event-stream", resp.headers.get("content-type", ""))
        body = resp.text
        self.assertIn('data: {"delta": "Hello ", "done": false}', body)
        self.assertIn('data: {"delta": "world", "done": false}', body)
        self.assertIn('"text": "Hello world"', body)
        self.assertIn('"model": "gemini-3.6-flash"', body)
        self.assertIn('"done": true', body)
        self.assertIn("data: [DONE]", body)
        mock_buffered.assert_not_called()
        mock_stream.assert_called_once()

    def test_stream_absent_returns_json(self):
        reserve, record = self._usage_patches()
        with reserve, record, mock.patch(
            "api.index.run_stateless_generate",
            return_value={
                "text": "Hello",
                "thoughts": "",
                "model": "gemini-3.6-flash",
                "thinking_mode": "off",
                "thinking_enabled": False,
            },
        ) as mock_buffered, mock.patch(
            "api.index.run_stateless_generate_stream"
        ) as mock_stream:
            resp = self.client.post("/api/generate", json={"prompt": "hi"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("content-type"), "application/json")
        self.assertEqual(resp.json()["text"], "Hello")
        self.assertEqual(resp.json()["model"], "gemini-3.6-flash")
        mock_stream.assert_not_called()
        mock_buffered.assert_called_once()

    def test_stream_error_becomes_sse_error_event(self):
        async def failing(*args, **kwargs):
            raise GenerationServiceError("boom", status_code=502, code="X")
            yield  # make this an async generator

        reserve, record = self._usage_patches()
        with reserve, record, mock.patch(
            "api.index.run_stateless_generate_stream", return_value=failing()
        ):
            resp = self.client.post("/api/generate", json={"prompt": "hi", "stream": True})
        self.assertEqual(resp.status_code, 200)
        self.assertIn('"error": "boom"', resp.text)
        self.assertIn('"code": "X"', resp.text)
        self.assertIn("data: [DONE]", resp.text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
