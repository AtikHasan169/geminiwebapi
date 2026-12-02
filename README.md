# Gemini Gateway · Developer Studio & 4-Protocol Multimodal API

A stateless multimodal API gateway and interactive developer studio that turns your Google Gemini web session cookies into four production-ready API protocols — **Gateway Extraction (`POST /api/generate` with Base64 JSON & Multipart)**, **OpenAI Chat Completions (`/v1/chat/completions`)**, **Anthropic Claude Messages (`/v1/messages`)**, and **Google Gemini Native (`/v1beta/models/{model}:generateContent`)**.

Every request executes inside an isolated single-turn context (`temporary=1`), strips web citation artifacts, auto-repairs structured JSON when requested, persists rotated session cookies automatically, and deletes the temporary Gemini conversation (`GzXR5e`) and staged image files immediately in `finally`.

---

## Core Features

- **Postman-Style API Playground Workbench**:
  - Unified split-pane request builder and response inspector with crisp **JSON & SSE syntax highlighting**.
  - **Gateway (`/api/generate`) Base64 JSON & Multipart Builder**: Defaults to `application/json` with a live synchronized Base64 JSON payload preview (`data:image/...` Data URI or raw Base64 string toggle) and one-click switching to `multipart/form-data` binary upload.
  - **Visual Composer <-> Raw JSON Two-Way Sync**: Edit system prompts, user prompts, target models, SSE streaming, and attached Base64 images visually while watching the protocol-exact JSON payload update in real time for OpenAI, Claude, and Gemini Native endpoints.
  - **Live Code Snippet Generator**: Ready-to-run `cURL`, `Python`, and `Node.js` snippets with readable Base64 truncation in previews and full payload copy.
- **Dual-Format Gateway Extraction API (`POST /api/generate`)**:
  - Accepts **`application/json`** (`images: ["<raw_base64_or_data_uri>"]`) by default as well as **`multipart/form-data`** binary file uploads (`files`) on the exact same endpoint.
  - Automatic magic-byte MIME detection (`JPEG`, `PNG`, `WEBP`) so raw Base64 strings work without requiring a `data:image/...;base64,` prefix.
- **Drop-In SDK Compatibility**:
  - **OpenAI Standard**: `GET /v1/models`, `POST /v1/chat/completions` (`messages`, `image_url` with Data URI / raw Base64 / HTTP URL, `response_format`, `stream: true|false`).
  - **Anthropic Claude Standard**: `GET /claude/v1/models`, `POST /v1/messages`, `POST /v1/messages/count_tokens` (`x-api-key`, `system`, base64 or URL `image` blocks, `thinking`, SSE streaming).
  - **Google Gemini Native v1beta**: `GET /v1beta/models`, `POST /v1beta/models/{model}:generateContent`, `POST /v1beta/models/{model}:streamGenerateContent` (`x-goog-api-key` or `?key=`, `systemInstruction`, `contents`, `inlineData`, `generationConfig`).
- **Live Account Model Discovery (`/api/models`)**:
  - Dynamically inspects the authenticated Google account (`otAQ7b` RPC / `WIZ_global_data`) to list live available models alongside resilient tier aliases (`gemini-auto`, `gemini-pro`, `gemini-flash`, `gemini-thinking`).
- **Encrypted Cookie Vault & Auto-Rotation (`/admin`)**:
  - Protected by `APP_PASSWORD`. Paste a **Full Browser Cookie Header** or **`__Secure-1PSID` + `__Secure-1PSIDTS`**, optionally bind a Google account slot (`/u/0/`, `/u/1/`), validate live against Gemini, and store encrypted on disk with background `RotateCookies` persistence.

---

## Protocol Quickstart Examples

### 1. Gateway Extraction API — Base64 JSON (Default)

Send `Content-Type: application/json` to `POST /api/generate` with either **raw Base64 strings** or **`data:image/...;base64,...` Data URIs** in `images`:

```python
import base64
import requests

with open("document.jpg", "rb") as f:
    image_b64 = base64.b64encode(f.read()).decode("utf-8")

resp = requests.post(
    "http://localhost:3000/api/generate",
    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
    json={
        "prompt": "Extract all visible fields into structured JSON",
        "model": "gemini-auto",   # gemini-auto | gemini-pro | gemini-flash | gemini-thinking
        "thinking": False,
        "json_mode": True,
        "images": [image_b64],    # accepts raw Base64 or "data:image/jpeg;base64,..."
    },
    timeout=90,
)
resp.raise_for_status()
print(resp.json()["text"])
```

#### Streaming (opt-in) — `POST /api/generate` with `"stream": true`

By default `/api/generate` (and `/api/generate/fast`) wait for the full answer and return one JSON object — every existing client keeps working exactly as before. Send `"stream": true` in the JSON body (or a `stream=true` form field, or `?stream=true` / `X-Stream: true` for raw-binary requests) and the same generation comes back as Server-Sent Events, text arriving as the model writes it — first words in about a second, like the Gemini website:

```bash
curl -N -X POST "http://localhost:3000/api/generate" \
  -H "Authorization: Bearer YOUR_APP_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "Write a haiku about rain", "model": "gemini-3.6-flash", "stream": true}'
```

Events:

```text
data: {"delta": "Soft rain", "done": false}
data: {"delta": " on the roof...", "done": false}
data: {"success": true, "mode": "standard", "model": "gemini-3.6-flash", "thinking_mode": "off", "thinking_enabled": false, "thoughts": "", "images_processed": 0, "payload_bytes": 0, "duration_ms": 2140, "text": "Soft rain on the roof...", "done": true, "usage": {"prompt_tokens": 8, "completion_tokens": 12, "total_tokens": 20}}
data: [DONE]
```

- Each `delta` is the new text since the previous event (append it). A rare `{"delta": "...", "reset": true}` means the model restarted the answer — replace your text instead of appending.
- The final event carries the same fields as the normal JSON response, plus `"done": true` and `"usage"` (usage headers are not sent on streamed responses).
- A failure mid-stream is `data: {"error": "...", "code": "...", "done": true}` followed by `[DONE]`, not a 500.
- Streaming is a single attempt with no retry loop (a retry would re-emit the answer from the start) — on error, retry with the normal non-streaming request. With `json_mode` the deltas are raw text; the final event carries the validated JSON, exactly like the buffered path.

#### Fast Binary Extraction (`POST /api/generate/fast` — Fastest & Lowest Overhead)

For the fastest response time and ~35–50% smaller wire payload than Base64 JSON, send binary images directly (`WebP` or `JPEG`) to `POST /api/generate/fast`. It defaults to `gemini-flash` with `thinking=false` and `json_mode=true`, and accepts either `multipart/form-data` or a raw `Content-Type: image/webp` binary stream:

```python
import requests

with open("document.webp", "rb") as f:
    resp = requests.post(
        "http://localhost:3000/api/generate/fast",
        headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
        data={
            "prompt": "Extract all fields into JSON",
            "model": "gemini-flash",
            "json_mode": "true",
        },
        files=[("files", ("document.webp", f, "image/webp"))],
        timeout=60,
    )
resp.raise_for_status()
print(resp.json()["text"])
```

Or stream a single binary image directly with zero multipart framing:

```bash
curl -X POST "http://localhost:3000/api/generate/fast?model=gemini-flash&json_mode=true" \
  -H "Authorization: Bearer YOUR_APP_PASSWORD" \
  -H "X-Prompt: Extract all fields into JSON" \
  -H "Content-Type: image/webp" \
  --data-binary "@document.webp"
```


---

### 2. OpenAI Chat Completions (`POST /v1/chat/completions`)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3000/v1",
    api_key="YOUR_APP_PASSWORD",
)

resp = client.chat.completions.create(
    model="gemini-auto",
    messages=[
        {"role": "system", "content": "Respond strictly with valid JSON."},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "Extract text from this image"},
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"},
                },
            ],
        },
    ],
    response_format={"type": "json_object"},
)
print(resp.choices[0].message.content)
```

---

### 3. Anthropic Claude Messages (`POST /v1/messages`)

```python
import anthropic

client = anthropic.Anthropic(
    base_url="http://localhost:3000",
    api_key="YOUR_APP_PASSWORD",
)

msg = client.messages.create(
    model="gemini-auto",
    max_tokens=1024,
    system="Respond concisely.",
    messages=[
        {
            "role": "user",
            "content": [
                {
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": "image/jpeg",
                        "data": image_b64,
                    },
                },
                {"type": "text", "text": "Summarize the document fields."},
            ],
        }
    ],
)
print(msg.content[0].text)
```

---

### 4. Google Gemini Native (`POST /v1beta/models/{model}:generateContent`)

```bash
curl -X POST "http://localhost:3000/v1beta/models/gemini-auto:generateContent" \
  -H "x-goog-api-key: YOUR_APP_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{
    "systemInstruction": {"parts": [{"text": "Return valid JSON only."}]},
    "contents": [{
      "role": "user",
      "parts": [
        {"text": "Return a JSON greeting."},
        {"inlineData": {"mimeType": "image/jpeg", "data": "<BASE64_IMAGE>"}}
      ]
    }],
    "generationConfig": {"responseMimeType": "application/json"}
  }'
```

---

## Authentication Headers

When `APP_PASSWORD` is configured, you can authenticate against any endpoint using your preferred SDK convention:

| Header / Query Parameter | Example | Typical Client |
| :--- | :--- | :--- |
| `Authorization` | `Authorization: Bearer <APP_PASSWORD>` | OpenAI SDK, `/api/generate`, cURL |
| `X-API-Key` / `x-api-key` | `x-api-key: <APP_PASSWORD>` | Anthropic Claude SDK, custom clients |
| `x-goog-api-key` | `x-goog-api-key: <APP_PASSWORD>` | Google GenAI SDK / REST |
| `?key=` | `?key=<APP_PASSWORD>` | Google Gemini REST query auth |

---

## Model Aliases

| Model ID | Tier | Description |
| :--- | :--- | :--- |
| `gemini-auto` | Default | Account-aware automatic routing with fallback across available Gemini tiers |
| `gemini-flash` | Fast | Low-latency multimodal OCR and high-throughput structured extraction |
| `gemini-pro` | Pro | Deep reasoning, complex schema extraction, and dense coding tasks |
| `gemini-thinking` | Reasoning | Extended multi-step reasoning (`thinking: true`) |

Query `GET /api/models` or `GET /v1/models` at any time to inspect live models discovered on the active Google session.

---

## Environment Variables

Copy `.env.example` to `.env` for local runs or configure these variables in your hosting platform (Vercel, Cloud Run, Render, Docker):

| Variable | Required | Description |
| :--- | :--- | :--- |
| `APP_PASSWORD` | Recommended | Password protecting `/admin` and accepted as the API key across all generation endpoints |
| `MONGODB_URI` | Recommended (Vercel) | MongoDB connection string (e.g. `mongodb+srv://...`) for persistent encrypted cookie storage across cold starts, with automatic local file fallback |
| `MONGODB_DB_NAME` | Optional | MongoDB database name (defaults to `gemini_gateway` or the database name in `MONGODB_URI`) |
| `GEMINI_COOKIES` / `GEMINI_COOKIE_HEADER` | Optional* | Full cookie header copied from a logged-in `https://gemini.google.com` request |
| `GEMINI_SECURE_1PSID` | Optional* | `__Secure-1PSID` cookie value (can also be configured live via the `/admin` UI) |
| `GEMINI_SECURE_1PSIDTS` | Optional* | `__Secure-1PSIDTS` cookie value |
| `GEMINI_AUTH_USER` | Optional | Google account slot index (`0`, `1`, `2`, ...) for multi-account browser sessions |
| `COOKIE_ENCRYPTION_SECRET` | Optional | Secret passphrase used to encrypt stored session cookies in MongoDB and on disk (falls back to `APP_PASSWORD`) |
| `COOKIE_STORE_PATH` | Optional | Custom path for the local encrypted cookie fallback file |

*\*Cookies can be supplied interactively through the `/admin` Cookie Config UI (persisted encrypted in MongoDB when `MONGODB_URI` is set) or via environment variables.*

### e-Passport NID check (`POST /api/nid/epassport`)

Checks an NID + date of birth through the e-Passport portal (`api/epassport_nid.py`): it deletes any existing portal drafts, creates a fresh draft, saves the birth date, runs the portal's NID check, deletes the draft, and answers `{ok, result: {status, fullName, fatherFullName, motherFullName, dateOfBirth, placeOfBirth}}` (`ok: true` only when the portal answers `PASSED`). Request body: `{"nid": "...", "dob": "DD/MM/YYYY"}` (also `DD-MM-YYYY`, `YYYY-MM-DD`, or `day`/`month`/`year` fields).

Set the refresh token, phone and optional check key in the admin panel (**e-Passport NID** section); they are stored in MongoDB (collection `epassport_session`, document `_id: "config"`, next to the token session) and shared by both gateway projects. A non-empty panel field wins; the env vars below are only fallbacks for empty panel fields. Saving a new refresh token in the panel deletes the stored token session so the new chain takes over.

| Variable | Required | Description |
| :--- | :--- | :--- |
| `MONGODB_URI` | Yes | Stores the e-Passport config and token session (collection `epassport_session`); the rotated refresh token is persisted here. The URI itself cannot be stored in Mongo, so it stays in Railway |
| `EPASSPORT_STATE_SECRET` | Optional | Encrypts the stored config and token session at rest (AES-256-GCM). Without it they are plain in your own MongoDB |
| `EPASSPORT_REFRESH_TOKEN` | Fallback | Seed refresh token, used only when the panel field is empty and MongoDB has no usable one (or the stored one stops working) |
| `EPASSPORT_PHONE` | Fallback | Mobile number saved in the check draft, used only when the panel field is empty |
| `EPASSPORT_CHECK_KEY` | Fallback | When set (panel or env), callers must send a matching `x-epassport-key` header |

Use the **same `MONGODB_URI` in both gateway projects** (and the same `EPASSPORT_STATE_SECRET` if you set one) so they share one e-Passport config and session document instead of rotating each other's refresh token away. In Railway that is the only e-Passport setup needed; everything else comes from the admin panel.

---

## Running & Deploying

### Local Development (Node.js + Vite React Studio)

```bash
npm install
npm run dev
```

Opens the studio and unified API gateway at `http://localhost:3000`.

### Production Build

```bash
npm run build
npm start
```

### Railway Deployment (24/7 Container · Multi-Stage Docker + React UI + Python FastAPI)

`railway.json` and the multi-stage `Dockerfile` are pre-configured so the exact same repo works on **both Railway and Vercel**:

1. **Push or Connect Repo to Railway**: In Railway, click **New Project &rarr; Deploy from GitHub repo** (or run `railway up` via the Railway CLI).
2. **Automatic Multi-Stage Build**: Railway reads `railway.json` and builds `Dockerfile` (Stage 1 compiles the Vite React Studio into `dist/`; Stage 2 runs Python FastAPI `uvicorn api.index:app` bound to Railway's dynamic `${PORT:-8000}` with healthchecks on `/api/health`).
3. **Database / Persistence on Railway** (choose either):
   - **Option A — Railway MongoDB Service or Atlas (`MONGO_URL` / `MONGODB_URI`)**: Add a MongoDB service in your Railway project and reference `${{MongoDB.MONGO_URL}}` (or set `MONGODB_URI` to MongoDB Atlas). The gateway automatically detects both `MONGODB_URI` and Railway's `MONGO_URL`.
   - **Option B — Railway Persistent Volume**: Attach a Railway Volume (e.g. mounted at `/data`). The gateway automatically detects `RAILWAY_VOLUME_MOUNT_PATH` and stores encrypted cookies and usage quotas on the persistent volume.
4. **Environment Variables**: Set `APP_PASSWORD` (recommended) in Railway **Variables**. Because Railway runs a persistent container, `GEMINI_AUTO_REFRESH=true` stays active 24/7 to rotate `__Secure-1PSIDTS` tokens in the background.

### Vercel Deployment (Serverless · React Studio + Python FastAPI Runtime)

`vercel.json` is pre-configured to compile the Vite React Studio (`dist/`) via `@vercel/static-build` and route all `/api/*`, `/v1/*`, `/claude/*`, `/v1beta/*`, and `/admin/*` requests to `api/index.py` while serving the SPA at `/` and `/admin`. Set `MONGODB_URI` and `APP_PASSWORD` in Vercel Project Environment Variables.

