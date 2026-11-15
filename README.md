# Gemini Gateway · Stateless Multi-Model Backend & Cookie Admin

A lightweight, hostable multimodal backend that turns your Google Gemini web session cookies into both a simple multipart extraction endpoint (`POST /api/generate`) and an OpenAI-compatible API (`POST /v1/chat/completions`, `GET /v1/models`) — with **single-request execution + immediate chat deletion**.

---

## Features

- **Public Test Extraction UI**: Choose from live discovered account models (`gemini-auto`, `Pro`, `Flash`, `Thinking`, plus account-specific versions), toggle **Extended Thinking** or **Strict JSON Mode**, edit or **Reset to Default** the prompt, attach/paste images, and inspect cleaned output.
- **Password-Protected Cookie Admin (`APP_PASSWORD`)**:
  - Paste either a **Full Browser Cookie Header** (e.g., copied from `otAQ7b` in DevTools) or the **`__Secure-1PSID` + `__Secure-1PSIDTS` pair**, plus an optional Google account slot (`/u/<N>/`).
  - Validates cookies live against Gemini on save, encrypts them at rest on server disk (`COOKIE_STORE_PATH`), and persists rotated cookies automatically. Raw cookies are never returned to the browser.
- **Hardened Stateless Execution**:
  - Automatic `RotateCookies` refresh, configurable retries (`GEMINI_MAX_RETRIES=3`), web citation artifact cleanup (`[cite: N]`, `[cite_start]`, `?code_reference`), and best-effort JSON repair when JSON mode is requested.
  - Ephemeral `/tmp` image files are wiped in `finally:`, `temporary=True` is sent, and the Gemini chat (`cid`) is deleted immediately after every request.

---

## API Endpoints (Bearer `<APP_PASSWORD>` or `X-API-Key`)

- `GET /api/models` — Live model list discovered from the active Google account (`gemini-auto`, `gemini-pro`, `gemini-flash`, `gemini-thinking`, etc.).
- `GET /v1/models` — OpenAI-compatible models list.
- `POST /api/generate` — Multipart form (`prompt`, optional `files`/`images`, `model`, `thinking`, `json_mode`) returning `{ "success": true, "model": "...", "text": "..." }`.
- `POST /v1/chat/completions` — OpenAI-compatible chat completions supporting text, `image_url` (`data:` base64 and `http(s):` URLs), `response_format`, `reasoning_effort`, and `stream: true | false`.

---

## Example External Script Calls

### Multipart (`POST /api/generate`)
```python
import requests

resp = requests.post(
    "https://your-host.example.com/api/generate",
    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
    data={"prompt": "Extract fields into JSON", "model": "gemini-auto", "json_mode": "true"},
    files=[("files", ("photo.jpg", open("photo.jpg", "rb"), "image/jpeg"))],
    timeout=90,
)
resp.raise_for_status()
print(resp.json()["text"])
```

### OpenAI SDK (`POST /v1/chat/completions`)
```python
from openai import OpenAI

client = OpenAI(base_url="https://your-host.example.com/v1", api_key="YOUR_APP_PASSWORD")
resp = client.chat.completions.create(
    model="gemini-auto",
    messages=[{"role": "user", "content": "Return JSON with ok=true"}],
    response_format={"type": "json_object"},
)
print(resp.choices[0].message.content)
```
