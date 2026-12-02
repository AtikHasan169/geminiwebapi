#!/usr/bin/env python3
"""Offline tests for POST /api/nid/epassport and the admin config
routes (api/epassport_nid.py).

The portal calls, token exchange and Mongo state load/save are faked
by monkeypatching the module-level _call / _exchange / _load_state /
_save_state (and _get_collection for the stored-document shapes), so
no internet, no Mongo and no real NID/DOB/phone/token are needed.

Run offline:  python3 tests/test_epassport_nid.py
"""
import asyncio
import base64
import os
import sys
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from api import epassport_nid  # noqa: E402

FAKE_NID = "1234567890"
FAKE_DOB = "15/01/1990"
FAKE_PHONE = "01712345678"

COMMON_DATA = {
    "/common-data/genders": [{"identifier": 1, "data": "Male"}],
    "/common-data/professions": [{"identifier": 2, "data": "Student"}],
    "/common-data/religions": [{"identifier": 3, "data": "Islam"}],
    "/common-data/citizenship-types": [{"identifier": 4, "data": "By Birth"}],
    "/common-data/nationalities": [{"identifier": 5, "data": "Bangladesh"}],
    "/common-data/districts": [{"identifier": 6, "data": "Kushtia"}],
    "/common-data/countries/phone-codes/new": [
        {"identifier": "BGD880", "country": "BANGLADESH", "countryAbbr": "BGD"},
        {"identifier": "IND91", "country": "INDIA", "countryAbbr": "IND"},
    ],
}

PASSED_CONTENT = {
    "checkStatus": "PASSED",
    "fullName": "Demo Person",
    "fatherFullName": "Demo Father",
    "motherFullName": "Demo Mother",
    "dateOfBirth": "1990-01-15",
    "placeOfBirth": "Kushtia",
}

ENV_KEYS = (
    "MONGODB_URI", "MONGO_URI", "MONGODB_URL",
    "EPASSPORT_PHONE", "EPASSPORT_REFRESH_TOKEN",
    "EPASSPORT_STATE_SECRET", "EPASSPORT_CHECK_KEY",
    "APP_PASSWORD", "ADMIN_PASSWORD", "GATEWAY_PASSWORD",
    "VITE_APP_PASSWORD",
)


class FakePortal:
    """Stand-in for epassport_nid._call; records (method, path, payload)."""

    def __init__(self, list_content=None, check_content=None, save_status=200):
        self.calls = []
        self.list_content = (
            [{"location": "Kushtia", "registrations": [{"id": 11}, {"id": 12}]},
             {"location": "Dhaka", "registrations": []}]
            if list_content is None else list_content
        )
        self.check_content = PASSED_CONTENT if check_content is None else check_content
        self.save_status = save_status

    def __call__(self, method, url, token, payload=None):
        path = url[len(epassport_nid.API):]
        self.calls.append((method, path, payload))
        if method == "GET" and path == "/registrations":
            return 200, {"content": self.list_content, "count": 2}
        if method == "DELETE" and path.startswith("/registrations/"):
            return 200, {}
        if method == "POST" and path == "/registrations":
            return 201, {"content": {"id": 99}}
        if method == "GET" and path in COMMON_DATA:
            return 200, {"content": COMMON_DATA[path]}
        if method == "PUT" and path == "/registrations/99/personal-information":
            return self.save_status, {}
        if method == "GET" and path.startswith("/registrations/99/nid?NID="):
            return 200, {"content": self.check_content}
        return 404, {}

    def sequence(self):
        return [(method, path) for method, path, _payload in self.calls]


class FakeCollection:
    """In-memory Mongo collection keyed by _id (state + config docs)."""

    def __init__(self):
        self.docs = {}

    @property
    def doc(self):
        return self.docs.get("active_session")

    @doc.setter
    def doc(self, value):
        if value is None:
            self.docs.pop("active_session", None)
        else:
            self.docs["active_session"] = value

    def find_one(self, query):
        doc = self.docs.get(query.get("_id"))
        return dict(doc) if doc else None

    def replace_one(self, query, doc, upsert=False):
        self.docs[doc["_id"]] = dict(doc)

    def delete_one(self, query):
        self.docs.pop(query.get("_id"), None)


class EpassportTestBase(unittest.TestCase):
    def setUp(self):
        self._saved_env = {key: os.environ.get(key) for key in ENV_KEYS}
        for key in ENV_KEYS:
            os.environ.pop(key, None)
        os.environ["MONGODB_URI"] = "mongodb://fake.invalid/gemini_gateway"
        os.environ["EPASSPORT_PHONE"] = FAKE_PHONE

        self.portal = FakePortal()
        self.events = []
        self.state = {
            "refresh_token": "stored-refresh",
            "access_token": "stored-access",
            "access_expires_at": time.time() + 600,
        }
        self.saved_states = []
        self.exchange_calls = []

        def fake_call(method, url, token, payload=None):
            self.events.append("call:" + method)
            return self.portal(method, url, token, payload)

        def fake_exchange(refresh_token):
            self.events.append("exchange")
            self.exchange_calls.append(refresh_token)
            return "new-access", "rotated-refresh", 899, 200

        def fake_load_state():
            return dict(self.state)

        def fake_save_state(state):
            self.events.append("save_state")
            self.saved_states.append(dict(state))

        self.fake_exchange = fake_exchange
        self._patches = {
            "call": mock.patch.object(epassport_nid, "_call", fake_call),
            "exchange": mock.patch.object(epassport_nid, "_exchange", fake_exchange),
            "load_state": mock.patch.object(
                epassport_nid, "_load_state", fake_load_state
            ),
            "save_state": mock.patch.object(
                epassport_nid, "_save_state", fake_save_state
            ),
            # Env-only effective config; admin/integration tests stop
            # this patch and use a fake Mongo collection instead.
            "load_effective_config": mock.patch.object(
                epassport_nid,
                "_load_effective_config",
                lambda: epassport_nid._effective_config(None),
            ),
        }
        for patcher in self._patches.values():
            patcher.start()

    def _stop_patch(self, name):
        patcher = self._patches.pop(name, None)
        if patcher is not None:
            patcher.stop()

    def tearDown(self):
        for patcher in reversed(list(self._patches.values())):
            patcher.stop()
        for key, value in self._saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def check(self, body=None, key=None):
        if body is None:
            body = {"nid": FAKE_NID, "dob": FAKE_DOB}
        return asyncio.run(epassport_nid.epassport_check(body, key))


class FlowTest(EpassportTestBase):
    def test_token_reuse_no_exchange(self):
        status, payload = self.check()
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["result"]["status"], "PASSED")
        self.assertEqual(payload["result"]["fullName"], "Demo Person")
        self.assertEqual(payload["result"]["fatherFullName"], "Demo Father")
        self.assertEqual(payload["result"]["motherFullName"], "Demo Mother")
        self.assertEqual(self.exchange_calls, [])
        self.assertEqual(self.saved_states, [])

    def test_delete_all_first_create_save_check_delete_after(self):
        status, _payload = self.check()
        self.assertEqual(status, 200)
        seq = self.portal.sequence()
        self.assertEqual(seq[0], ("GET", "/registrations"))
        self.assertEqual(seq[1], ("DELETE", "/registrations/11"))
        self.assertEqual(seq[2], ("DELETE", "/registrations/12"))
        self.assertEqual(seq[3], ("POST", "/registrations"))
        put_idx = seq.index(("PUT", "/registrations/99/personal-information"))
        nid_idx = next(
            i for i, (_m, p) in enumerate(seq) if p.startswith("/registrations/99/nid?")
        )
        self.assertLess(put_idx, nid_idx)
        self.assertEqual(seq[-1], ("DELETE", "/registrations/99"))
        # The NID went in the check query string.
        self.assertIn("NID=" + FAKE_NID, seq[nid_idx][1])

    def test_save_payload_country_and_phone(self):
        self.check()
        payload = next(
            p for m, path, p in self.portal.calls
            if m == "PUT" and path.endswith("/personal-information")
        )
        self.assertEqual(payload["country"], {"id": "BGD"})
        self.assertEqual(payload["phoneCode"], "BGD880")
        self.assertEqual(payload["phoneNumber"], "8801712345678")
        self.assertEqual(payload["dob"], "1990-01-15")
        self.assertEqual(payload["fullName"], epassport_nid.HOLDER_NAME)
        self.assertEqual(payload["placeOfBirth"], "Kushtia")
        self.assertEqual(payload["gender"], 1)
        self.assertEqual(payload["profession"], {"id": 2})
        self.assertEqual(payload["religion"], {"id": 3})
        self.assertEqual(payload["citizenshipType"], {"id": 4})
        self.assertEqual(payload["nationality"], {"id": 5})
        self.assertEqual(payload["district"], {"id": 6})

    def test_dict_list_shape(self):
        self.portal.list_content = {"registrations": [{"id": 21}]}
        status, _payload = self.check()
        self.assertEqual(status, 200)
        seq = self.portal.sequence()
        self.assertEqual(seq[1], ("DELETE", "/registrations/21"))
        self.assertEqual(seq[2], ("POST", "/registrations"))

    def test_refresh_rotation_persisted_before_use(self):
        self.state["access_expires_at"] = time.time() - 10
        status, payload = self.check()
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.exchange_calls, ["stored-refresh"])
        self.assertEqual(len(self.saved_states), 1)
        self.assertEqual(self.saved_states[0]["refresh_token"], "rotated-refresh")
        self.assertEqual(self.saved_states[0]["access_token"], "new-access")
        self.assertGreater(self.saved_states[0]["access_expires_at"], time.time())
        # Persisted before the first portal call used the new token.
        self.assertLess(
            self.events.index("save_state"),
            next(i for i, e in enumerate(self.events) if e.startswith("call:")),
        )

    def test_seed_used_when_no_stored_state(self):
        self.state = {}
        os.environ["EPASSPORT_REFRESH_TOKEN"] = "seed-refresh"
        status, _payload = self.check()
        self.assertEqual(status, 200)
        self.assertEqual(self.exchange_calls, ["seed-refresh"])
        self.assertEqual(self.saved_states[0]["refresh_token"], "rotated-refresh")

    def test_seed_retry_when_stored_refresh_fails(self):
        self.state["access_expires_at"] = time.time() - 10
        os.environ["EPASSPORT_REFRESH_TOKEN"] = "seed-refresh"

        def flaky_exchange(refresh_token):
            self.exchange_calls.append(refresh_token)
            if refresh_token == "stored-refresh":
                return "", "", 0, 401
            return "new-access", "rotated-refresh", 899, 200

        with mock.patch.object(epassport_nid, "_exchange", flaky_exchange):
            status, _payload = self.check()
        self.assertEqual(status, 200)
        self.assertEqual(self.exchange_calls, ["stored-refresh", "seed-refresh"])

    def test_exchange_failure_502_no_token_leak(self):
        self.state["access_expires_at"] = time.time() - 10
        with mock.patch.object(
            epassport_nid, "_exchange", lambda token: ("", "", 0, 401)
        ):
            status, payload = self.check()
        self.assertEqual(status, 502)
        self.assertEqual(payload["code"], "upstream_error")
        self.assertNotIn("stored-refresh", str(payload))
        self.assertEqual(self.portal.calls, [])

    def test_non_passed_200_ok_false(self):
        self.portal.check_content = {"checkStatus": "FAILED"}
        status, payload = self.check()
        self.assertEqual(status, 200, payload)
        self.assertFalse(payload["ok"])
        self.assertEqual(
            payload["result"],
            {
                "status": "FAILED",
                "fullName": None,
                "fatherFullName": None,
                "motherFullName": None,
                "dateOfBirth": None,
                "placeOfBirth": None,
            },
        )

    def test_save_failure_502_and_draft_still_deleted(self):
        self.portal.save_status = 400
        status, payload = self.check()
        self.assertEqual(status, 502)
        self.assertEqual(payload["code"], "upstream_error")
        self.assertEqual(self.portal.sequence()[-1], ("DELETE", "/registrations/99"))


class ValidationTest(EpassportTestBase):
    def test_bad_nid(self):
        for nid in ("12345", "12345678901", "abcdefghij", "", None):
            status, payload = self.check({"nid": nid, "dob": FAKE_DOB})
            self.assertEqual(status, 400, nid)
            self.assertEqual(payload["code"], "bad_request")
        self.assertEqual(self.portal.calls, [])

    def test_nid_spaces_stripped_and_lengths(self):
        status, _payload = self.check({"nid": "1234 567 890", "dob": FAKE_DOB})
        self.assertEqual(status, 200)
        for nid in ("1" * 13, "1" * 17):
            status, _payload = self.check({"nid": nid, "dob": FAKE_DOB})
            self.assertEqual(status, 200, nid)

    def test_bad_dob(self):
        for dob in ("31/02/1990", "1990-13-01", "not-a-date", "", None):
            status, payload = self.check({"nid": FAKE_NID, "dob": dob})
            self.assertEqual(status, 400, dob)
            self.assertEqual(payload["code"], "bad_request")

    def test_dob_formats(self):
        for dob in ("15/01/1990", "15-01-1990", "1990-01-15"):
            status, _payload = self.check({"nid": FAKE_NID, "dob": dob})
            self.assertEqual(status, 200, dob)
            payload = [
                p for m, path, p in self.portal.calls
                if m == "PUT" and path.endswith("/personal-information")
            ][-1]
            self.assertEqual(payload["dob"], "1990-01-15")

    def test_day_month_year_input(self):
        status, _payload = self.check(
            {"nid": FAKE_NID, "day": "15", "month": "1", "year": "1990"}
        )
        self.assertEqual(status, 200)
        payload = next(
            p for m, path, p in self.portal.calls
            if m == "PUT" and path.endswith("/personal-information")
        )
        self.assertEqual(payload["dob"], "1990-01-15")
        status, payload = self.check(
            {"nid": FAKE_NID, "day": 31, "month": 2, "year": 1990}
        )
        self.assertEqual(status, 400)
        self.assertEqual(payload["code"], "bad_request")


class ConfigAndGateTest(EpassportTestBase):
    def test_missing_phone_not_configured(self):
        os.environ.pop("EPASSPORT_PHONE", None)
        status, payload = self.check()
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")

    def test_missing_mongo_not_configured(self):
        os.environ.pop("MONGODB_URI", None)
        status, payload = self.check()
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")

    def test_missing_seed_not_configured(self):
        self.state = {}
        status, payload = self.check()
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")
        self.assertEqual(self.exchange_calls, [])

    def test_check_key_gate(self):
        os.environ["EPASSPORT_CHECK_KEY"] = "gate-secret"
        # Gate runs before validation: even a bad body gets 401.
        status, payload = self.check({"nid": "bad"}, key="wrong")
        self.assertEqual(status, 401)
        self.assertEqual(payload["code"], "unauthorized")
        status, payload = self.check(key=None)
        self.assertEqual(status, 401)
        status, payload = self.check(key="gate-secret")
        self.assertEqual(status, 200, payload)


class StoredShapeTest(EpassportTestBase):
    """Real _load_state/_save_state against a fake Mongo collection."""

    def setUp(self):
        super().setUp()
        # Undo the load/save/config fakes; keep _call/_exchange faked.
        for name in ("load_state", "save_state", "load_effective_config"):
            self._stop_patch(name)
        self.collection = FakeCollection()
        self._coll_patch = mock.patch.object(
            epassport_nid, "_get_collection", lambda: self.collection
        )
        self._coll_patch.start()

    def tearDown(self):
        self._coll_patch.stop()
        super().tearDown()

    def test_plain_shape_round_trip(self):
        state = {
            "refresh_token": "r1",
            "access_token": "a1",
            "access_expires_at": 1234567890.5,
        }
        epassport_nid._save_state(state)
        doc = self.collection.doc
        self.assertEqual(doc["_id"], "active_session")
        self.assertEqual(doc["state"], state)
        self.assertNotIn("blob", doc)
        self.assertIsInstance(doc["updated_at"], float)
        self.assertEqual(epassport_nid._load_state(), state)

    def test_encrypted_blob_round_trip(self):
        os.environ["EPASSPORT_STATE_SECRET"] = "state-secret"
        state = {
            "refresh_token": "r1",
            "access_token": "a1",
            "access_expires_at": 1234567890.5,
        }
        epassport_nid._save_state(state)
        doc = self.collection.doc
        self.assertNotIn("state", doc)
        raw = base64.b64decode(doc["blob"])
        # iv12 | tag16 | ciphertext layout.
        self.assertGreater(len(raw), 28)
        self.assertNotIn(b"r1", raw)
        self.assertEqual(epassport_nid._load_state(), state)

    def test_plain_readable_with_secret_then_save_encrypts(self):
        state = {
            "refresh_token": "r1",
            "access_token": "a1",
            "access_expires_at": time.time() + 600,
        }
        epassport_nid._save_state(state)  # plain, no secret yet
        os.environ["EPASSPORT_STATE_SECRET"] = "state-secret"
        self.assertEqual(epassport_nid._load_state(), state)
        epassport_nid._save_state(state)
        self.assertIn("blob", self.collection.doc)
        self.assertNotIn("state", self.collection.doc)

    def test_blob_without_secret_not_configured(self):
        os.environ["EPASSPORT_STATE_SECRET"] = "state-secret"
        epassport_nid._save_state(
            {"refresh_token": "r1", "access_token": "a1", "access_expires_at": 1.0}
        )
        os.environ.pop("EPASSPORT_STATE_SECRET", None)
        with self.assertRaises(epassport_nid._NotConfigured):
            epassport_nid._load_state()
        status, payload = self.check()
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")


class RouteTest(EpassportTestBase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault("IDENTITY_SESSION_SECRET", "test-identity-secret")
        from api.index import app
        from fastapi.testclient import TestClient

        cls.client = TestClient(app)

    def test_route_and_gate_header(self):
        os.environ["EPASSPORT_CHECK_KEY"] = "gate-secret"
        resp = self.client.post(
            "/api/nid/epassport", json={"nid": FAKE_NID, "dob": FAKE_DOB}
        )
        self.assertEqual(resp.status_code, 401, resp.text)
        resp = self.client.post(
            "/api/nid/epassport",
            json={"nid": FAKE_NID, "dob": FAKE_DOB},
            headers={"x-epassport-key": "gate-secret"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertTrue(resp.json()["ok"])

    def test_route_bad_json(self):
        resp = self.client.post(
            "/api/nid/epassport",
            content=b"not json",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["code"], "bad_request")


class AdminConfigTest(EpassportTestBase):
    """Panel config in the fake Mongo collection (real load/save)."""

    def setUp(self):
        super().setUp()
        for name in ("load_state", "save_state", "load_effective_config"):
            self._stop_patch(name)
        self.collection = FakeCollection()
        self._coll_patch = mock.patch.object(
            epassport_nid, "_get_collection", lambda: self.collection
        )
        self._coll_patch.start()

    def tearDown(self):
        self._coll_patch.stop()
        super().tearDown()

    def put_state(self, refresh="old-refresh", expires=None):
        self.collection.docs["active_session"] = {
            "_id": "active_session",
            "state": {
                "refresh_token": refresh,
                "access_token": "old-access",
                "access_expires_at": (
                    time.time() + 600 if expires is None else expires
                ),
            },
            "updated_at": 1700000000.5,
        }

    def test_save_panel_config_then_check_uses_it(self):
        os.environ.pop("EPASSPORT_PHONE", None)
        os.environ["EPASSPORT_CHECK_KEY"] = "env-key"
        os.environ["EPASSPORT_REFRESH_TOKEN"] = "env-refresh-token"
        self.put_state()
        status, payload = epassport_nid.admin_save(
            {
                "refresh_token": "panel-refresh-token",
                "phone": "01812345678",
                "check_key": "panel-key",
            }
        )
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["configured"], payload)
        self.assertEqual(payload["refresh_token_source"], "panel")
        self.assertEqual(payload["phone"], "01812345678")
        self.assertEqual(payload["phone_source"], "panel")
        self.assertEqual(payload["check_key_source"], "panel")
        # Saving the refresh token cleared the old token state.
        self.assertNotIn("active_session", self.collection.docs)
        self.assertIn("config", self.collection.docs)

        # Panel check key wins over the env key.
        status, _payload = self.check(key="env-key")
        self.assertEqual(status, 401)
        status, payload = self.check(key="panel-key")
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.exchange_calls, ["panel-refresh-token"])
        put = next(
            p for m, path, p in self.portal.calls
            if m == "PUT" and path.endswith("/personal-information")
        )
        self.assertEqual(put["phoneNumber"], "8801812345678")
        # Rotation persisted into a fresh state document.
        self.assertIn("active_session", self.collection.docs)

    def test_status_never_contains_secrets(self):
        status, payload = epassport_nid.admin_save(
            {
                "refresh_token": "panel-refresh-token",
                "phone": FAKE_PHONE,
                "check_key": "panel-key",
            }
        )
        self.assertEqual(status, 200, payload)
        for blob in (str(payload), str(epassport_nid.admin_status())):
            self.assertNotIn("panel-refresh-token", blob)
            self.assertNotIn("panel-key", blob)
        self.assertTrue(payload["has_refresh_token"])
        self.assertTrue(payload["has_check_key"])
        self.assertIsInstance(payload["config_updated_at"], float)

    def test_reset_clears_config_and_state(self):
        os.environ.pop("EPASSPORT_PHONE", None)
        epassport_nid.admin_save(
            {"refresh_token": "panel-refresh-token", "phone": FAKE_PHONE}
        )
        self.put_state()
        status, payload = epassport_nid.admin_reset()
        self.assertEqual(status, 200, payload)
        self.assertEqual(self.collection.docs, {})
        self.assertFalse(payload["configured"])
        self.assertFalse(payload["has_refresh_token"])
        self.assertEqual(payload["phone"], "")
        self.assertFalse(payload["token_state_present"])
        self.assertTrue(payload["mongo_reachable"])

    def test_env_fallback_still_works(self):
        os.environ["EPASSPORT_CHECK_KEY"] = "env-key"
        os.environ["EPASSPORT_REFRESH_TOKEN"] = "env-refresh-token"
        status = epassport_nid.admin_status()
        self.assertTrue(status["configured"], status)
        self.assertEqual(status["refresh_token_source"], "env")
        self.assertEqual(status["phone_source"], "env")
        self.assertEqual(status["check_key_source"], "env")
        code, payload = self.check(key="env-key")
        self.assertEqual(code, 200, payload)
        self.assertEqual(self.exchange_calls, ["env-refresh-token"])

    def test_post_without_mongo_500(self):
        os.environ.pop("MONGODB_URI", None)
        status, payload = epassport_nid.admin_save({"phone": FAKE_PHONE})
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")
        self.assertIn("MONGODB_URI", payload["error"])
        status, payload = epassport_nid.admin_reset()
        self.assertEqual(status, 500)
        self.assertEqual(payload["code"], "not_configured")
        status = epassport_nid.admin_status()
        self.assertFalse(status["configured"])
        self.assertFalse(status["mongo_configured"])
        self.assertIsNone(status["mongo_reachable"])
        self.assertEqual(status["phone"], FAKE_PHONE)
        self.assertEqual(status["phone_source"], "env")

    def test_saving_refresh_token_clears_old_state(self):
        self.put_state()
        # Phone-only save leaves the state alone.
        status, _payload = epassport_nid.admin_save({"phone": "01812345678"})
        self.assertEqual(status, 200)
        self.assertIn("active_session", self.collection.docs)
        # New refresh token clears it.
        status, _payload = epassport_nid.admin_save(
            {"refresh_token": "new-refresh-token"}
        )
        self.assertEqual(status, 200)
        self.assertNotIn("active_session", self.collection.docs)
        # Clearing the refresh token clears it too.
        self.put_state()
        status, payload = epassport_nid.admin_save({"refresh_token": ""})
        self.assertEqual(status, 200, payload)
        self.assertNotIn("active_session", self.collection.docs)
        self.assertFalse(payload["has_refresh_token"])

    def test_validation_omitted_unchanged_and_clear(self):
        epassport_nid.admin_save(
            {
                "refresh_token": "panel-refresh-token",
                "phone": FAKE_PHONE,
                "check_key": "panel-key",
            }
        )
        status, _payload = epassport_nid.admin_save({"check_key": ""})
        self.assertEqual(status, 200)
        config, _updated = epassport_nid._load_panel_config()
        self.assertEqual(config["refresh_token"], "panel-refresh-token")
        self.assertEqual(config["phone"], FAKE_PHONE)
        self.assertEqual(config["check_key"], "")
        for body in (
            {"refresh_token": "short"},
            {"refresh_token": "has space token"},
            {"refresh_token": 12345678},
            {"phone": "12345"},
            {"phone": "abcdefghij"},
            {"phone": "+44 20 7946 0958"},
            {"check_key": "x" * 201},
        ):
            status, payload = epassport_nid.admin_save(body)
            self.assertEqual(status, 400, body)
            self.assertEqual(payload["code"], "bad_request")

    def test_encrypted_config_shape_and_undecryptable(self):
        os.environ["EPASSPORT_STATE_SECRET"] = "state-secret"
        status, payload = epassport_nid.admin_save(
            {
                "refresh_token": "panel-refresh-token",
                "phone": FAKE_PHONE,
                "check_key": "panel-key",
            }
        )
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["encryption_on"])
        doc = self.collection.docs["config"]
        self.assertIn("blob", doc)
        self.assertNotIn("config", doc)
        self.assertNotIn("panel-refresh-token", str(doc))
        self.assertNotIn("panel-key", str(doc))
        config, _updated = epassport_nid._load_panel_config()
        self.assertEqual(config["refresh_token"], "panel-refresh-token")

        os.environ.pop("EPASSPORT_STATE_SECRET", None)
        status = epassport_nid.admin_status()
        self.assertFalse(status["configured"])
        self.assertTrue(status["mongo_reachable"])
        self.assertIn("error", status)
        code, payload = self.check(key="panel-key")
        self.assertEqual(code, 500)
        self.assertEqual(payload["code"], "not_configured")
        self.assertEqual(self.portal.calls, [])
        # Reset still works on an undecryptable config.
        code, _payload = epassport_nid.admin_reset()
        self.assertEqual(code, 200)
        self.assertEqual(self.collection.docs, {})

    def test_mongo_unreachable_status_and_check_502(self):
        class BrokenCollection:
            def find_one(self, query):
                raise RuntimeError("down")

        self._coll_patch.stop()
        self._coll_patch = mock.patch.object(
            epassport_nid, "_get_collection", lambda: BrokenCollection()
        )
        self._coll_patch.start()
        os.environ["EPASSPORT_CHECK_KEY"] = "env-key"
        status = epassport_nid.admin_status()
        self.assertFalse(status["configured"])
        self.assertTrue(status["mongo_configured"])
        self.assertFalse(status["mongo_reachable"])
        self.assertEqual(status["phone"], FAKE_PHONE)
        # No silent gate bypass: 502 whether or not a key is sent.
        for key in ("env-key", "wrong", None):
            code, payload = self.check(key=key)
            self.assertEqual(code, 502, key)
            self.assertEqual(payload["code"], "upstream_error")
        self.assertEqual(self.portal.calls, [])

    def test_state_source_in_status(self):
        expires = time.time() + 600
        self.put_state(expires=expires)
        status = epassport_nid.admin_status()
        self.assertTrue(status["configured"], status)
        self.assertTrue(status["has_refresh_token"])
        self.assertEqual(status["refresh_token_source"], "state")
        self.assertTrue(status["token_state_present"])
        self.assertEqual(status["token_state_updated_at"], 1700000000.5)
        self.assertEqual(status["access_expires_at"], expires)
        self.assertIsNone(status["config_updated_at"])
        self.assertFalse(status["has_check_key"])
        self.assertIsNone(status["check_key_source"])


class AdminRouteTest(EpassportTestBase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault("IDENTITY_SESSION_SECRET", "test-identity-secret")
        from api.index import app
        from fastapi.testclient import TestClient

        cls.client = TestClient(app)

    def setUp(self):
        super().setUp()
        for name in ("load_state", "save_state", "load_effective_config"):
            self._stop_patch(name)
        self.collection = FakeCollection()
        self._coll_patch = mock.patch.object(
            epassport_nid, "_get_collection", lambda: self.collection
        )
        self._coll_patch.start()

    def tearDown(self):
        self._coll_patch.stop()
        super().tearDown()

    def auth_headers(self):
        return {"Authorization": "Bearer admin-pass"}

    def test_admin_auth_required_and_no_secret_leak(self):
        os.environ["APP_PASSWORD"] = "admin-pass"
        self.assertEqual(self.client.get("/api/admin/epassport").status_code, 401)
        self.assertEqual(
            self.client.post(
                "/api/admin/epassport", json={"phone": FAKE_PHONE}
            ).status_code,
            401,
        )
        self.assertEqual(
            self.client.post("/api/admin/epassport/reset").status_code, 401
        )
        resp = self.client.post(
            "/api/admin/epassport",
            json={
                "refresh_token": "panel-refresh-token",
                "phone": FAKE_PHONE,
                "check_key": "panel-key",
            },
            headers=self.auth_headers(),
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        resp = self.client.get(
            "/api/admin/epassport", headers=self.auth_headers()
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertNotIn("panel-refresh-token", resp.text)
        self.assertNotIn("panel-key", resp.text)
        self.assertTrue(resp.json()["configured"])

    def test_admin_post_without_mongo_route_500(self):
        os.environ["APP_PASSWORD"] = "admin-pass"
        os.environ.pop("MONGODB_URI", None)
        resp = self.client.post(
            "/api/admin/epassport",
            json={"phone": FAKE_PHONE},
            headers=self.auth_headers(),
        )
        self.assertEqual(resp.status_code, 500, resp.text)
        self.assertEqual(resp.json()["code"], "not_configured")
        resp = self.client.get(
            "/api/admin/epassport", headers=self.auth_headers()
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertFalse(resp.json()["mongo_configured"])

    def test_admin_validation_route_400(self):
        os.environ["APP_PASSWORD"] = "admin-pass"
        resp = self.client.post(
            "/api/admin/epassport",
            json={"phone": "12345"},
            headers=self.auth_headers(),
        )
        self.assertEqual(resp.status_code, 400, resp.text)
        self.assertEqual(resp.json()["code"], "bad_request")
        self.assertIn("error", resp.json())


if __name__ == "__main__":
    unittest.main(verbosity=2)
