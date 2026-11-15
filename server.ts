import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { GoogleGenAI } from '@google/genai';
import {
  GeminiWebError,
  generateWithGeminiCookies,
  type UploadedImageInput,
} from './geminiWebClient.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = 3000;
const SESSION_COOKIE_NAME = 'gateway_session';
const SESSION_TTL_SECONDS = 60 * 60 * 12;
const MAX_TOTAL_BYTES = 4_500_000;
const MAX_SINGLE_FILE_BYTES = 4_000_000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
const COOKIE_SALT = 'gemini-gateway-cookie-store-v1';

interface StoredCookies {
  secure_1psid: string;
  secure_1psidts: string;
  updated_at: string;
}

let memoryCookieStore: StoredCookies | null = null;

function getAppPassword(): string {
  return (process.env.APP_PASSWORD || '').trim();
}

function isAuthRequired(): boolean {
  return getAppPassword().length > 0;
}

function getSigningKey(): string {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const pwd = getAppPassword();
  if (pwd) {
    return crypto
      .createHmac('sha256', pwd)
      .update('gemini-gateway-session-key')
      .digest('hex');
  }
  return EPHEMERAL_SECRET;
}

function getCookieStorePath(): string {
  const configured = (process.env.COOKIE_STORE_PATH || '').trim();
  return configured || path.join(os.tmpdir(), 'gemini_cookie_store.enc');
}

function deriveAesKey(): Buffer {
  return crypto.pbkdf2Sync(getSigningKey(), COOKIE_SALT, 200_000, 32, 'sha256');
}

async function loadCookiesFromDisk(): Promise<StoredCookies | null> {
  const storePath = getCookieStorePath();
  try {
    const raw = await fs.readFile(storePath);
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveAesKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<StoredCookies>;
    if (parsed.secure_1psid && parsed.secure_1psidts) {
      return {
        secure_1psid: parsed.secure_1psid.trim(),
        secure_1psidts: parsed.secure_1psidts.trim(),
        updated_at: parsed.updated_at || new Date().toISOString(),
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function saveEncryptedCookies(psid: string, psidts: string): Promise<StoredCookies> {
  const record: StoredCookies = {
    secure_1psid: psid.trim(),
    secure_1psidts: psidts.trim(),
    updated_at: new Date().toISOString(),
  };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveAesKey(), iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const storePath = getCookieStorePath();
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  memoryCookieStore = record;
  return record;
}

async function clearEncryptedCookies(): Promise<void> {
  memoryCookieStore = null;
  await fs.rm(getCookieStorePath(), { force: true }).catch(() => {});
}

async function getActiveCookies(): Promise<{
  secure_1psid: string;
  secure_1psidts: string;
  source: 'admin_store' | 'env';
} | null> {
  if (!memoryCookieStore) {
    memoryCookieStore = await loadCookiesFromDisk();
  }
  if (memoryCookieStore) {
    return {
      secure_1psid: memoryCookieStore.secure_1psid,
      secure_1psidts: memoryCookieStore.secure_1psidts,
      source: 'admin_store',
    };
  }
  const envPsid = (process.env.GEMINI_SECURE_1PSID || '').trim();
  const envPsidts = (process.env.GEMINI_SECURE_1PSIDTS || '').trim();
  if (envPsid && envPsidts) {
    return {
      secure_1psid: envPsid,
      secure_1psidts: envPsidts,
      source: 'env',
    };
  }
  return null;
}

async function getCookieStatus() {
  if (!memoryCookieStore) {
    memoryCookieStore = await loadCookiesFromDisk();
  }
  if (memoryCookieStore) {
    return {
      configured: true,
      source: 'admin_store' as const,
      updatedAt: memoryCookieStore.updated_at,
    };
  }
  const envPsid = (process.env.GEMINI_SECURE_1PSID || '').trim();
  const envPsidts = (process.env.GEMINI_SECURE_1PSIDTS || '').trim();
  if (envPsid && envPsidts) {
    return {
      configured: true,
      source: 'env' as const,
      updatedAt: null,
    };
  }
  return {
    configured: false,
    source: 'none' as const,
    updatedAt: null,
  };
}

function createSessionToken(): string {
  const issuedAt = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = `${issuedAt}.${nonce}`;
  const sig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifySessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [issuedAtStr, nonce, providedSig] = parts;
  if (!/^\d+$/.test(issuedAtStr) || !nonce || !providedSig) return false;
  const age = Math.floor(Date.now() / 1000) - Number(issuedAtStr);
  if (age < 0 || age > SESSION_TTL_SECONDS) return false;
  const payload = `${issuedAtStr}.${nonce}`;
  const expectedSig = crypto.createHmac('sha256', getSigningKey()).update(payload).digest('hex');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    if (key) result[key] = val;
  }
  return result;
}

function verifyPassword(candidate: string): boolean {
  const configured = getAppPassword();
  if (!configured) return true;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(configured, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function extractAdminToken(req: Request): string | undefined {
  const headerVal = req.headers['x-admin-token'];
  const headerToken = (Array.isArray(headerVal) ? headerVal[0] : headerVal || '').trim();
  if (headerToken) return headerToken;
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME];
}

function isHttpsRequest(req: Request): boolean {
  const proto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  return req.secure || proto.includes('https');
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthRequired()) {
    next();
    return;
  }
  if (!verifySessionToken(extractAdminToken(req))) {
    res.status(401).json({ detail: 'Admin sign-in required.' });
    return;
  }
  next();
}

function requireApiOrAdminAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthRequired()) {
    next();
    return;
  }

  const authHeader = (req.headers.authorization || '').trim();
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (verifyPassword(token)) {
      next();
      return;
    }
  }

  const apiKeyHeader = req.headers['x-api-key'];
  const apiKey = (Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader || '').trim();
  if (apiKey && verifyPassword(apiKey)) {
    next();
    return;
  }

  if (verifySessionToken(extractAdminToken(req))) {
    next();
    return;
  }

  res.status(401).json({
    detail: 'Unauthorized. Send Authorization: Bearer <APP_PASSWORD>, X-API-Key, or sign in.',
  });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_SINGLE_FILE_BYTES,
    files: 20,
  },
});

const PYTHON_EXPORT_FILES = [
  'api/index.py',
  'api/cookie_store.py',
  'api/gemini_service.py',
  'api/auth.py',
  'frontend/index.html',
  'frontend/style.css',
  'frontend/app.js',
  'requirements.txt',
  'vercel.json',
  'Dockerfile',
  'README.md',
];

async function createServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, X-API-Key, X-Admin-Token, Content-Type',
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/auth/status', (req, res) => {
    const authRequired = isAuthRequired();
    const authenticated = !authRequired || verifySessionToken(extractAdminToken(req));
    res.json({ authRequired, authenticated });
  });

  app.post('/api/login', (req, res) => {
    if (!isAuthRequired()) {
      res.json({ ok: true });
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!verifyPassword(password)) {
      res.status(401).json({ detail: 'Invalid APP_PASSWORD.' });
      return;
    }
    const token = createSessionToken();
    const isHttps = isHttpsRequest(req);
    res.cookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: isHttps ? 'none' : 'lax',
      secure: isHttps,
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: '/',
    });
    res.json({ ok: true, adminToken: token });
  });

  app.post('/api/logout', (req, res) => {
    const isHttps = isHttpsRequest(req);
    res.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: isHttps ? 'none' : 'lax',
      secure: isHttps,
      path: '/',
    });
    res.json({ ok: true });
  });

  app.get('/api/admin/cookies', requireAdminAuth, async (_req, res) => {
    res.json(await getCookieStatus());
  });

  app.post('/api/admin/cookies', requireAdminAuth, async (req, res) => {
    const psid = typeof req.body?.secure_1psid === 'string' ? req.body.secure_1psid.trim() : '';
    const psidts = typeof req.body?.secure_1psidts === 'string' ? req.body.secure_1psidts.trim() : '';
    if (!psid || !psidts) {
      res.status(400).json({ detail: 'Both __Secure-1PSID and __Secure-1PSIDTS are required.' });
      return;
    }
    await saveEncryptedCookies(psid, psidts);
    res.json(await getCookieStatus());
  });

  app.delete('/api/admin/cookies', requireAdminAuth, async (_req, res) => {
    await clearEncryptedCookies();
    res.json(await getCookieStatus());
  });

  app.get('/api/python-bundle', requireAdminAuth, async (_req, res) => {
    try {
      const files = await Promise.all(
        PYTHON_EXPORT_FILES.map(async (relPath) => {
          const absPath = path.join(__dirname, relPath);
          const content = await fs.readFile(absPath, 'utf8');
          return { path: relPath, content };
        }),
      );
      res.json({ files });
    } catch (err) {
      res.status(500).json({ detail: `Failed to read Python export files: ${(err as Error).message}` });
    }
  });

  app.post(
    '/api/generate',
    requireApiOrAdminAuth,
    upload.fields([
      { name: 'files', maxCount: 10 },
      { name: 'images', maxCount: 10 },
    ]),
    async (req, res) => {
      const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
      if (!rawPrompt) {
        res.status(400).json({ detail: 'Field "prompt" is required and cannot be empty.' });
        return;
      }

      const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const uploadedFiles = [...(filesMap.files || []), ...(filesMap.images || [])];
      const totalBytes = uploadedFiles.reduce((sum, f) => sum + f.size, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        res.status(413).json({ detail: 'Total upload payload exceeds 4.5 MB limit.' });
        return;
      }

      const requestedModel =
        typeof req.body?.model === 'string' && req.body.model.trim()
          ? req.body.model.trim()
          : 'pro';

      const activeCookies = await getActiveCookies();
      const apiKey = (process.env.GEMINI_API_KEY || '').trim();

      if (!activeCookies && !apiKey) {
        res.status(503).json({
          detail:
            'No Google session cookies configured. Open Cookie Admin, sign in with APP_PASSWORD, and save __Secure-1PSID and __Secure-1PSIDTS.',
        });
        return;
      }

      const tempDir = path.join(os.tmpdir(), `gemini_gw_node_${crypto.randomUUID()}`);
      try {
        await fs.mkdir(tempDir, { recursive: true });
        const stagedImages: Array<{
          filename: string;
          mimeType: string;
          buffer: Buffer;
        }> = [];

        for (let i = 0; i < uploadedFiles.length; i += 1) {
          const file = uploadedFiles[i];
          const mime = (file.mimetype || '').toLowerCase();
          if (!ALLOWED_MIME_TYPES.has(mime)) {
            res.status(400).json({
              detail: `Unsupported image type (${mime || 'unknown'}). Allowed: JPEG, PNG, WEBP.`,
            });
            return;
          }
          const ext = MIME_TO_EXT[mime];
          const filename = `img_${i + 1}${ext}`;
          const tempPath = path.join(tempDir, filename);
          await fs.writeFile(tempPath, file.buffer);
          const diskBytes = await fs.readFile(tempPath);
          stagedImages.push({
            filename,
            mimeType: mime,
            buffer: diskBytes,
          });
        }

        // Primary execution path: use Google session cookies saved in Cookie Admin (or env)
        if (activeCookies) {
          const webFiles: UploadedImageInput[] = stagedImages.map((img) => ({
            filename: img.filename,
            mimeType: img.mimeType,
            buffer: img.buffer,
          }));
          const webResult = await generateWithGeminiCookies({
            psid: activeCookies.secure_1psid,
            psidts: activeCookies.secure_1psidts,
            prompt: rawPrompt,
            files: webFiles,
            requestedModel,
          });
          if (webResult.rotatedCookies && activeCookies.source === 'admin_store') {
            await saveEncryptedCookies(
              webResult.rotatedCookies.psid,
              webResult.rotatedCookies.psidts,
            ).catch(() => {});
          }
          res.json({
            success: true,
            model: webResult.model,
            text: webResult.text,
          });
          return;
        }

        // Fallback execution path: @google/genai when no session cookies are saved
        const activeModel = 'gemini-4-hydrogen';
        const ai = new GoogleGenAI({
          apiKey,
          httpOptions: {
            headers: {
              'User-Agent': 'aistudio-build',
            },
          },
        });

        const imageParts = stagedImages.map((img) => ({
          inlineData: {
            mimeType: img.mimeType,
            data: img.buffer.toString('base64'),
          },
        }));

        const response = await ai.models.generateContent({
          model: activeModel,
          contents: {
            parts: [...imageParts, { text: rawPrompt }],
          },
        });

        const text = response.text || '';
        if (!text.trim()) {
          res.status(502).json({ detail: 'Model returned an empty response.' });
          return;
        }

        res.json({
          success: true,
          model: activeModel,
          text,
        });
      } catch (err) {
        if (err instanceof GeminiWebError) {
          res.status(err.statusCode).json({ detail: err.message });
          return;
        }
        const errorObj = err as Error & { status?: number };
        const rawMsg = errorObj.message || 'Generation failed.';
        let readableMsg = rawMsg;
        if (rawMsg.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(rawMsg) as { error?: { message?: string; status?: string } };
            if (parsed.error?.message) {
              readableMsg = parsed.error.message;
            }
          } catch {
            // Keep rawMsg
          }
        }
        if (
          errorObj.status === 403 ||
          readableMsg.includes('PERMISSION_DENIED') ||
          readableMsg.includes('free tier is not available')
        ) {
          res.status(403).json({
            detail:
              'API key free tier is unavailable on this project (403). Save your __Secure-1PSID and __Secure-1PSIDTS cookies in Cookie Admin instead—no paid API key is required.',
          });
          return;
        }
        if (errorObj.status === 429 || readableMsg.includes('429') || readableMsg.includes('RESOURCE_EXHAUSTED')) {
          res.status(429).json({ detail: 'Rate limit reached (429). Please retry shortly.' });
          return;
        }
        if (readableMsg.includes('API_KEY_INVALID') || readableMsg.includes('API key not valid')) {
          res.status(400).json({
            detail:
              'Invalid API key. Save your __Secure-1PSID and __Secure-1PSIDTS cookies in Cookie Admin or update GEMINI_API_KEY.',
          });
          return;
        }
        res.status(500).json({ detail: readableMsg });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  app.use((err: Error & { code?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (err?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({ detail: 'An uploaded image exceeds the 4 MB single-file limit.' });
      return;
    }
    if (err) {
      res.status(400).json({ detail: err.message || 'Upload error.' });
      return;
    }
    next();
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Gemini Gateway server running on http://0.0.0.0:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
