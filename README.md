# Gemini Gateway · Minimal Stateless Backend & Cookie Admin

A lightweight, hostable multimodal backend that lets your external scripts call Gemini with a text `prompt` plus zero or more uploaded images (`POST /api/generate`). The only web UI is a password-protected **Cookie Admin** page where you enter or rotate your Google session cookies (`__Secure-1PSID` and `__Secure-1PSIDTS`) without redeploying.

---

## Architecture

- **Web Interface (Cookie Admin Only)**: Protected by `APP_PASSWORD` (signed HTTP-only `SameSite=Strict` session cookie). Lets you enter, update, or clear `__Secure-1PSID` and `__Secure-1PSIDTS`, view masked configuration status, and copy ready-to-use `curl` / Python `requests` snippets.
- **Encrypted Cookie Store**: Submitted cookies are held in memory and persisted to an encrypted file on disk (`COOKIE_STORE_PATH`, default `/tmp/gemini_cookie_store.enc`), falling back to `GEMINI_SECURE_1PSID` / `GEMINI_SECURE_1PSIDTS` env vars if unset. Raw cookies are never returned to the browser or logged.
- **External Script Endpoint (`POST /api/generate`)**:
  - Auth: `Authorization: Bearer <APP_PASSWORD>` or `X-API-Key: <APP_PASSWORD>` (plus admin session cookie).
  - Body: `multipart/form-data` with `prompt` (required), `files` or `images` (0 or more JPEG/PNG/WEBP images), and optional `model` (defaults to `pro` on Python `gemini-webapi`, no silent downgrade to Flash).
  - Statelessness: Ephemeral `/tmp` image files are deleted in `finally:`, `temporary=True` is passed when supported, and `await client.delete_chat(response.cid)` is called in `finally:` so no chat history remains.
  - Response: `{ "success": true, "model": "...", "text": "..." }`.

---

## Example External Script Call (Python)

```python
import requests

url = "https://your-hosted-backend.example.com/api/generate"
headers = {"Authorization": "Bearer YOUR_APP_PASSWORD"}
data = {"prompt": "Extract the fields into JSON", "model": "pro"}
files = [("files", ("photo.jpg", open("photo.jpg", "rb"), "image/jpeg"))]

resp = requests.post(url, headers=headers, data=data, files=files, timeout=90)
resp.raise_for_status()
print(resp.json()["text"])
```

---

## Hosting Notes (Docker / Render / Railway / VPS vs. Vercel)

- **Persistent Container (`Dockerfile`)**: Recommended. Keeps `GEMINI_AUTO_REFRESH=true` running in the background and preserves `COOKIE_STORE_PATH` across requests (mount a volume such as `/data/gemini_cookie_store.enc` if you want cookies to survive container redeploys).
- **Vercel Serverless (`vercel.json`)**: Enforces a 4.5 MB request body limit and freezes/wipes `/tmp` across cold starts (`GEMINI_AUTO_REFRESH=false` automatically when `VERCEL` is set). Compress images before uploading and set `GEMINI_SECURE_1PSID` / `GEMINI_SECURE_1PSIDTS` in env vars if cold starts occur frequently.
