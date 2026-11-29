# NID/BRN identity check for the Gemini web API

Drop-in endpoints so the already-hosted teal deployment
(`geminiwebapi-teal.vercel.app`) can serve as the proxy the Family Card
bookmarklet panel needs for its NID/BRN check — no session-proxy
hosting required for this check.

Background: the panel (browser JS on bhata.gov.bd) cannot call
`services.nidw.gov.bd` or `everify.bdris.gov.bd` directly — neither
government server sends CORS headers. The panel therefore calls a
proxy. These endpoints are that proxy, running on the same Vercel
deployment that already serves the OCR API. OCR goes through this
project's own `run_stateless_generate` (gemini-2.5-flash), so no
external OCR token is needed.

## Files

Unzip this package into the repo root (`geminiwebapi/`):

| File | Goes to |
|---|---|
| `api/identity_check.py` | `api/identity_check.py` (new) — NID + BRN logic: sessions, CSRF, captcha, OCR, validate, maths solver, name extraction |
| `api/identity_routes.py` | `api/identity_routes.py` (new) — FastAPI routes + `register_identity_routes(app)` |
| `patches/index.patch` | apply with `git apply patches/index.patch` — adds the import + `register_identity_routes(app)` call to `api/index.py` |
| `tests/test_identity_check.py` | `tests/test_identity_check.py` (new) — offline tests, fake NID/BDRIS servers |
| `README_IDENTITY_CHECK.md` | this file |

No new dependencies: stdlib only for the upstream calls
(`urllib`, `http.cookiejar`, `html.parser`, `re`). `requirements.txt`
is untouched.

## Install

```sh
git apply patches/index.patch
python3 -m py_compile api/identity_check.py api/identity_routes.py api/index.py
python3 tests/test_identity_check.py   # offline, no token, no internet
```

Then commit and push; Vercel deploys. The panel URLs are:

```
https://<your-teal-domain>/api/nid/health
https://<your-teal-domain>/api/nid/start
https://<your-teal-domain>/api/nid/validate
https://<your-teal-domain>/api/brn/health
https://<your-teal-domain>/api/brn/start
https://<your-teal-domain>/api/brn/validate
```

## Env vars

| Var | Required? | Notes |
|---|---|---|
| `IDENTITY_SESSION_SECRET` | Recommended | HMAC secret for the stateless session blobs. Set a long random value in Vercel. |
| `APP_PASSWORD` | Fallback | Used as the session secret only when `IDENTITY_SESSION_SECRET` is unset. |
| `NID_BASE_URL` / `BRN_BASE_URL` | No | Upstream overrides; defaults are the real NID portal / BDRIS site. Only for tests. |

With neither `IDENTITY_SESSION_SECRET` nor `APP_PASSWORD` set, `start`
answers 500 `not_configured` — the blob cannot be signed safely
without a stable secret (Vercel may route start and validate to
different instances, so an in-process random secret would break
validation).

## API (same shapes as the dummy site's `/__nid__/` + `/__brn__/` proxy)

Only the path prefix changes (`/api/nid/` instead of `/__nid__/`).
Field names are identical, so the panel works unchanged apart from
the base URL.

- `GET /api/nid/health` → `200 {"ok": true}` (same for `/api/brn/health`)
- `POST /api/nid/start` (no body) → `200 {"ok": true, "session_id", "captcha_image": "data:image/png;base64,...", "captcha_guess", "ocr_ok", "ocr_error"}` or `502 {"ok": false, "error", "code": "nid_unreachable"}`
  - `captcha_guess` is the OCR read; `ocr_ok` false + `ocr_error`
    (`timeout` / `failed`) means the panel shows the captcha box for
    a manual answer. OCR failure never fails start.
  - `session_id` is an opaque HMAC-signed blob (cookies + CSRF +
    10-minute expiry). Never log it or put it in a URL.
- `POST /api/nid/validate` `{session_id, nid, day, month, year, captcha}` → `200 {"ok": true, "result": {...}, "fields": [...]?}` (`fields` only on SUCCESS, the next step's form fields), `400 {"ok": false, "error", "code": "bad_request" | "bad_session"}`, `502 nid_unreachable`
- `POST /api/brn/start` → same shape as NID start, plus
  `"captcha_question"` (the raw OCR text). The captcha is a maths
  problem, so `captcha_guess` is the SOLVED answer (e.g. `"55"`).
  `captcha_image` is a GIF data URL.
- `POST /api/brn/validate` `{session_id, brn, day, month, year, captcha}` → `200 {"ok": true, "result": {"status": "SUCCESS", "data": {...}}}` or `{"status": "FAILED", "error": "..."}`. On SUCCESS, `data` carries the full BDRIS record, including `name_bangla`, `father_bangla`, `mother_bangla` for the panel's exact name check. A wrong BRN + DOB returns FAILED `"No Record Found"`.

## Security / trade-offs (read before deploying)

- **No auth on these six endpoints, by design.** The panel calls
  them from the browser with no token, and a Bearer token in panel
  JS would be public. Instead, every OCR call is counted through
  the existing usage system (`check_and_reserve_usage` /
  `record_completed_usage`, model `gemini-2.5-flash`), so the
  project's quotas bound abuse. A refused reservation only skips
  the OCR guess — start still returns the captcha image for manual
  entry. The endpoints never log NIDs, BRNs, DOBs or the secret.
- **Stateless sessions.** Start returns a signed blob instead of a
  server-side session (Vercel serverless has no shared memory).
  A blob is replayable inside its 10-minute window — unlike the
  dummy proxy, validate does NOT consume it. In practice the
  government sites reject a reused captcha, so a replay surfaces
  as a normal FAILURE, not a false success. The blob carries the
  upstream cookies + CSRF token, HMAC-signed; tampering or expiry
  is rejected with `bad_session`.
- **CORS is already wide open** on this app (`allow_origin_regex=".*"`),
  so the panel on bhata.gov.bd can call these endpoints directly.

## Panel side (still to do, separate work)

The panel (sidepanel.js v4.9.111-live) currently calls relative
`/__nid__/` + `/__brn__/` paths. A future panel version needs the
proxy-address setting (localStorage, e.g. `fc_pro_check_proxy`) so
the health/start/validate calls go to
`<proxy>/api/nid/...` and `<proxy>/api/brn/...` instead. Until that
panel version ships, these endpoints are live but unused by the panel.

## Tests

`tests/test_identity_check.py` (stdlib unittest, FastAPI TestClient)
mirrors the dummy's `tests/nid_proxy_test.py` (11 checks) and
`tests/brn_proxy_test.py` (12 checks): health, start captcha +
guess, OCR failure still returns the image, validate success /
failure / unknown + expired session, blob reuse inside the window,
upstream down, OCR stall timeout, fast OCR retry + quota refusal,
maths solver both shapes (`2+2=?` and bare `2+2`, `+`/`-`/`x`/`/`,
Unicode minus), session tamper + expiry + wrong kind, cookie
round-trip. Runs offline with fake NID/BDRIS servers and a stubbed
OCR function — no real NID/BRN, no token, no internet.
