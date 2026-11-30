# Stage 1: Build the React + Tailwind Dashboard SPA
FROM node:20-slim AS frontend-builder

WORKDIR /app

COPY package.json tsconfig.json vite.config.ts index.html ./
COPY src/ ./src/

RUN npm install --legacy-peer-deps --no-audit --no-fund && npm run build

# Stage 2: Production Python FastAPI + gemini-webapi Runtime (Railway / Docker / VPS)
FROM python:3.11-slim

WORKDIR /app

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    GEMINI_AUTO_REFRESH=true \
    GEMINI_COOKIE_PATH=/tmp/gemini_cookies \
    PORT=8000

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY api/ ./api/
COPY frontend/ ./frontend/
COPY --from=frontend-builder /app/dist ./dist
COPY vercel.json railway.json Dockerfile README.md ./

EXPOSE 8000

CMD ["sh", "-c", "uvicorn api.index:app --host 0.0.0.0 --port ${PORT:-8000}"]
