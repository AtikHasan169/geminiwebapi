# Gemini Gateway · Dark Obsidian Developer Studio & 4-Protocol API

A hostable multimodal backend and developer studio that turns your Google Gemini web session cookies into four standard API protocols — **Multipart**, **OpenAI**, **Anthropic Claude**, and **Google Gemini Native** — with strict **single-request execution + immediate chat deletion**.

---

## Features

- **Postman-Style API Playground (Public)**:
  - Interactive request workbench supporting HTTP Method, editable URL path, editable Headers key-value table, raw JSON / Multipart Form body editors, live `cURL` / Python / Node.js snippet generation, and a real response inspector with HTTP status, millisecond timing, payload size, and headers.
- **Live Model Registry & Explorer (`/api/models`)**:
  - Dynamically discovers models available on the authenticated Google account (`otAQ7b`) alongside smart tier aliases (`gemini-auto`, `gemini-pro`, `gemini-flash`, `gemini-thinking`).
- **4-Protocol API Gateway (Node.js + Python FastAPI)**:
  - **Multipart**: `POST /api/generate`
  - **OpenAI Compatible**: `GET /v1/models`, `POST /v1/chat/completions` (`messages`, `image_url`, `response_format`, `stream: true|false`)
  - **Anthropic Claude Compatible**: `GET /claude/v1/models`, `POST /v1/messages`, `POST /v1/messages/count_tokens` (`x-api-key`, `system`, base64/URL `image` blocks, `thinking`, SSE streaming)
  - **Google Gemini Native Compatible**: `GET /v1beta/models`, `POST /v1beta/models/{model}:generateContent`, `POST /v1beta/models/{model}:streamGenerateContent` (`x-goog-api-key` or `?key=`, `systemInstruction`, `contents`, `inlineData`, `generationConfig`)
- **Password-Protected Cookie Admin (`APP_PASSWORD`)**:
  - Paste either a **Full Browser Cookie Header** or the **`__Secure-1PSID` + `__Secure-1PSIDTS` pair**, plus an optional Google account slot (`/u/<N>/`).
  - Live-validated against Gemini, encrypted on server disk (`COOKIE_STORE_PATH`), and auto-updated on `RotateCookies`.
