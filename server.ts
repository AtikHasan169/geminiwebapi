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
  buildPublicModelList,
  discoverGeminiAccountModels,
  GeminiWebError,
  generateWithGeminiCookies,
  parseCookieHeaderString,
  sanitizeAuthUser,
  type CookieCredentialsInput,
  type PublicModelInfo,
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
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
const COOKIE_SALT = 'gemini-gateway-cookie-store-v1';

type CookieMode = 'header' | 'pair';

interface StoredCookies {
  mode: CookieMode;
  cookie_header?: string;
  secure_1psid: string;
  secure_1psidts: string;
  auth_user: string;
  updated_at: string;
}

let memoryCookieStore: StoredCookies | null = null;
let cachedModelsEntry: {
  fingerprint: string;
  fetchedAt: number;
  models: PublicModelInfo[];
} | null = null;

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

function computeFingerprint(psid: string, authUser: string): string {
  return crypto
    .createHash('sha256')
    .update(`${psid}|${authUser}`)
    .digest('hex')
    .slice(0, 12);
}

function normalizeCookieRecord(input: {
  mode?: CookieMode;
  cookie_header?: string;
  secure_1psid?: string;
  secure_1psidts?: string;
  auth_user?: string;
  updated_at?: string;
}): StoredCookies {
  const authUser = sanitizeAuthUser(input.auth_user);
  const rawHeader = (input.cookie_header || '').trim();
  const mode: CookieMode = input.mode || (rawHeader ? 'header' : 'pair');

  let psid = (input.secure_1psid || '').trim();
  let psidts = (input.secure_1psidts || '').trim();

  if (mode === 'header' && rawHeader) {
    const parsed = parseCookieHeaderString(rawHeader);
    psid = parsed.get('__Secure-1PSID') || psid;
    psidts = parsed.get('__Secure-1PSIDTS') || psidts;
  }

  return {
    mode,
    cookie_header: mode === 'header' ? rawHeader : undefined,
    secure_1psid: psid,
    secure_1psidts: psidts,
    auth_user: authUser,
    updated_at: input.updated_at || new Date().toISOString(),
  };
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
    const normalized = normalizeCookieRecord(parsed);
    if (normalized.secure_1psid && (normalized.secure_1psidts || normalized.cookie_header)) {
      return normalized;
    }
  } catch {
    return null;
  }
  return null;
}

async function saveEncryptedCookies(input: {
  mode: CookieMode;
  cookie_header?: string;
  secure_1psid?: string;
  secure_1psidts?: string;
  auth_user?: string;
}): Promise<StoredCookies> {
  const record = normalizeCookieRecord({
    ...input,
    updated_at: new Date().toISOString(),
  });
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveAesKey(), iv);
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  const storePath = getCookieStorePath();
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  await fs.writeFile(storePath, Buffer.concat([iv, tag, encrypted]), { mode: 0o600 });
  memoryCookieStore = record;
  cachedModelsEntry = null;
  return record;
}

async function clearEncryptedCookies(): Promise<void> {
  memoryCookieStore = null;
  cachedModelsEntry = null;
  await fs.rm(getCookieStorePath(), { force: true }).catch(() => {});
}

async function getActiveCookies(): Promise<{
  mode: CookieMode;
  cookieHeader?: string;
  psid: string;
  psidts: string;
  authUser: string;
  source: 'admin_store' | 'env';
  updatedAt: string | null;
  fingerprint: string;
} | null> {
  if (!memoryCookieStore) {
    memoryCookieStore = await loadCookiesFromDisk();
  }
  if (memoryCookieStore) {
    return {
      mode: memoryCookieStore.mode,
      cookieHeader: memoryCookieStore.cookie_header,
      psid: memoryCookieStore.secure_1psid,
      psidts: memoryCookieStore.secure_1psidts,
      authUser: memoryCookieStore.auth_user,
      source: 'admin_store',
      updatedAt: memoryCookieStore.updated_at,
      fingerprint: computeFingerprint(memoryCookieStore.secure_1psid, memoryCookieStore.auth_user),
    };
  }

  const envHeader = (process.env.GEMINI_COOKIES || '').trim();
  const envAuthUser = sanitizeAuthUser(process.env.GEMINI_AUTH_USER);
  if (envHeader) {
    const parsed = parseCookieHeaderString(envHeader);
    const psid = parsed.get('__Secure-1PSID') || (process.env.GEMINI_SECURE_1PSID || '').trim();
    const psidts =
      parsed.get('__Secure-1PSIDTS') || (process.env.GEMINI_SECURE_1PSIDTS || '').trim();
    if (psid) {
      return {
        mode: 'header',
        cookieHeader: envHeader,
        psid,
        psidts,
        authUser: envAuthUser,
        source: 'env',
        updatedAt: null,
        fingerprint: computeFingerprint(psid, envAuthUser),
      };
    }
  }

  const envPsid = (process.env.GEMINI_SECURE_1PSID || '').trim();
  const envPsidts = (process.env.GEMINI_SECURE_1PSIDTS || '').trim();
  if (envPsid && envPsidts) {
    return {
      mode: 'pair',
      psid: envPsid,
      psidts: envPsidts,
      authUser: envAuthUser,
      source: 'env',
      updatedAt: null,
      fingerprint: computeFingerprint(envPsid, envAuthUser),
    };
  }
  return null;
}

async function getCookieStatus() {
  const active = await getActiveCookies();
  if (!active) {
    return {
      configured: false,
      source: 'none' as const,
      mode: null,
      authUser: '',
      fingerprint: null,
      updatedAt: null,
    };
  }
  return {
    configured: true,
    source: active.source,
    mode: active.mode,
    authUser: active.authUser,
    fingerprint: active.fingerprint,
    updatedAt: active.updatedAt,
  };
}

function toCookieInput(active: NonNullable<Awaited<ReturnType<typeof getActiveCookies>>>): CookieCredentialsInput {
  return {
    cookieHeader: active.cookieHeader,
    psid: active.psid,
    psidts: active.psidts,
    authUser: active.authUser,
  };
}

async function persistRotatedIfNeeded(
  active: NonNullable<Awaited<ReturnType<typeof getActiveCookies>>>,
  rotated?: { psid: string; psidts: string; cookieHeader: string },
): Promise<void> {
  if (!rotated || active.source !== 'admin_store') return;
  await saveEncryptedCookies({
    mode: active.mode,
    cookie_header: active.mode === 'header' ? rotated.cookieHeader : undefined,
    secure_1psid: rotated.psid,
    secure_1psidts: rotated.psidts,
    auth_user: active.authUser,
  }).catch(() => {});
}

async function getAvailableModelsCached(): Promise<{
  models: PublicModelInfo[];
  liveDiscovered: boolean;
}> {
  const active = await getActiveCookies();
  if (!active) {
    return {
      models: buildPublicModelList([]),
      liveDiscovered: false,
    };
  }

  if (
    cachedModelsEntry &&
    cachedModelsEntry.fingerprint === active.fingerprint &&
    Date.now() - cachedModelsEntry.fetchedAt < MODEL_CACHE_TTL_MS
  ) {
    return { models: cachedModelsEntry.models, liveDiscovered: true };
  }

  try {
    const discovered = await discoverGeminiAccountModels(toCookieInput(active));
    await persistRotatedIfNeeded(active, discovered.rotatedCookies);
    cachedModelsEntry = {
      fingerprint: active.fingerprint,
      fetchedAt: Date.now(),
      models: discovered.models,
    };
    return { models: discovered.models, liveDiscovered: true };
  } catch {
    return {
      models: buildPublicModelList([]),
      liveDiscovered: false,
    };
  }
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

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

async function resolveImageUrlToInput(
  urlStr: string,
  index: number,
  tempDir: string,
): Promise<UploadedImageInput> {
  if (urlStr.startsWith('data:')) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(urlStr);
    if (!match) {
      throw new GeminiWebError(`Invalid data URL image at index ${index}.`, 400, 'INVALID_IMAGE');
    }
    const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    if (!ALLOWED_MIME_TYPES.has(mime)) {
      throw new GeminiWebError(
        `Unsupported image MIME type (${mime}). Allowed: JPEG, PNG, WEBP.`,
        400,
        'UNSUPPORTED_IMAGE',
      );
    }
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new GeminiWebError(`Image #${index} exceeds 4 MB limit.`, 413, 'PAYLOAD_TOO_LARGE');
    }
    const filename = `openai_img_${index}${MIME_TO_EXT[mime]}`;
    await fs.writeFile(path.join(tempDir, filename), buffer);
    return { filename, mimeType: mime, buffer };
  }

  if (/^https?:\/\//i.test(urlStr)) {
    const resp = await fetch(urlStr, { signal: AbortSignal.timeout(20_000) });
    if (!resp.ok) {
      throw new GeminiWebError(`Failed to fetch image URL (${resp.status}).`, 400, 'IMAGE_FETCH_FAILED');
    }
    const contentType = (resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
    const mime = contentType === 'image/jpg' ? 'image/jpeg' : contentType;
    if (!ALLOWED_MIME_TYPES.has(mime)) {
      throw new GeminiWebError(
        `Remote image has unsupported type (${mime}). Allowed: JPEG, PNG, WEBP.`,
        400,
        'UNSUPPORTED_IMAGE',
      );
    }
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (buffer.byteLength > MAX_SINGLE_FILE_BYTES) {
      throw new GeminiWebError(`Remote image #${index} exceeds 4 MB limit.`, 413, 'PAYLOAD_TOO_LARGE');
    }
    const filename = `openai_img_${index}${MIME_TO_EXT[mime]}`;
    await fs.writeFile(path.join(tempDir, filename), buffer);
    return { filename, mimeType: mime, buffer };
  }

  throw new GeminiWebError('image_url must be a data: URL or http(s) URL.', 400, 'INVALID_IMAGE_URL');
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

  const corsMiddleware = (req: Request, res: Response, next: NextFunction) => {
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
  };

  app.use('/api', corsMiddleware);
  app.use('/v1', corsMiddleware);
  app.use(express.json({ limit: '10mb' }));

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

  app.get('/api/models', async (req, res) => {
    if (req.query.refresh === '1') {
      cachedModelsEntry = null;
    }
    const data = await getAvailableModelsCached();
    res.json(data);
  });

  app.get('/v1/models', requireApiOrAdminAuth, async (_req, res) => {
    const { models } = await getAvailableModelsCached();
    const created = Math.floor(Date.now() / 1000);
    res.json({
      object: 'list',
      data: models.map((m) => ({
        id: m.id,
        object: 'model',
        created,
        owned_by: 'google-gemini-web',
      })),
    });
  });

  app.get('/api/admin/cookies', requireAdminAuth, async (_req, res) => {
    res.json(await getCookieStatus());
  });

  app.post('/api/admin/cookies', requireAdminAuth, async (req, res) => {
    const rawHeader = typeof req.body?.cookie_header === 'string' ? req.body.cookie_header.trim() : '';
    const rawPsid = typeof req.body?.secure_1psid === 'string' ? req.body.secure_1psid.trim() : '';
    const rawPsidts =
      typeof req.body?.secure_1psidts === 'string' ? req.body.secure_1psidts.trim() : '';
    const rawAuthUser = typeof req.body?.auth_user === 'string' ? req.body.auth_user.trim() : '';
    const requestedMode: CookieMode =
      req.body?.mode === 'header' || rawHeader ? 'header' : 'pair';

    const parsedHeader = rawHeader ? parseCookieHeaderString(rawHeader) : null;
    const psid = parsedHeader?.get('__Secure-1PSID') || rawPsid;
    const psidts = parsedHeader?.get('__Secure-1PSIDTS') || rawPsidts;
    const authUser = sanitizeAuthUser(rawAuthUser);

    if (requestedMode === 'header') {
      if (!rawHeader) {
        res.status(400).json({ detail: 'Paste the full Cookie header string from gemini.google.com.' });
        return;
      }
      if (!psid) {
        res.status(400).json({
          detail: 'The Cookie header must contain __Secure-1PSID.',
        });
        return;
      }
    } else if (!psid || !psidts) {
      res.status(400).json({ detail: 'Both __Secure-1PSID and __Secure-1PSIDTS are required.' });
      return;
    }

    try {
      const validation = await discoverGeminiAccountModels({
        cookieHeader: requestedMode === 'header' ? rawHeader : undefined,
        psid,
        psidts,
        authUser,
      });

      const finalPsid = validation.rotatedCookies?.psid || psid;
      const finalPsidts = validation.rotatedCookies?.psidts || psidts;
      const finalHeader =
        requestedMode === 'header'
          ? validation.rotatedCookies?.cookieHeader || rawHeader
          : undefined;

      await saveEncryptedCookies({
        mode: requestedMode,
        cookie_header: finalHeader,
        secure_1psid: finalPsid,
        secure_1psidts: finalPsidts,
        auth_user: authUser,
      });

      cachedModelsEntry = {
        fingerprint: computeFingerprint(finalPsid, authUser),
        fetchedAt: Date.now(),
        models: validation.models,
      };

      const statusPayload = await getCookieStatus();
      res.json({
        ...statusPayload,
        availableModels: validation.models,
      });
    } catch (err) {
      if (err instanceof GeminiWebError) {
        res.status(err.statusCode).json({ detail: err.message });
        return;
      }
      res.status(502).json({
        detail: `Cookie validation failed: ${(err as Error).message || 'Unable to verify session.'}`,
      });
    }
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
          : 'gemini-auto';
      const extendedThinking =
        String(req.body?.thinking || '').toLowerCase() === 'true' ||
        String(req.body?.thinking || '') === '1';
      const jsonMode =
        String(req.body?.json_mode || '').toLowerCase() === 'true' ||
        String(req.body?.json_mode || '') === '1';

      const activeCookies = await getActiveCookies();
      const apiKey = (process.env.GEMINI_API_KEY || '').trim();

      if (!activeCookies && !apiKey) {
        res.status(503).json({
          detail:
            'No Google session cookies configured. Open Cookie Admin, sign in with APP_PASSWORD, and paste your Gemini Cookie header or 1PSID/1PSIDTS pair.',
        });
        return;
      }

      const tempDir = path.join(os.tmpdir(), `gemini_gw_node_${crypto.randomUUID()}`);
      try {
        await fs.mkdir(tempDir, { recursive: true });
        const stagedImages: UploadedImageInput[] = [];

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

        if (activeCookies) {
          const webResult = await generateWithGeminiCookies({
            credentials: toCookieInput(activeCookies),
            prompt: rawPrompt,
            files: stagedImages,
            requestedModel,
            extendedThinking,
            jsonMode,
            maxRetries: 3,
          });
          await persistRotatedIfNeeded(activeCookies, webResult.rotatedCookies);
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
            const parsed = JSON.parse(rawMsg) as { error?: { message?: string } };
            if (parsed.error?.message) readableMsg = parsed.error.message;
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
              'API key free tier is unavailable on this project (403). Save your Gemini cookies in Cookie Admin instead—no paid API key is required.',
          });
          return;
        }
        if (errorObj.status === 429 || readableMsg.includes('429') || readableMsg.includes('RESOURCE_EXHAUSTED')) {
          res.status(429).json({ detail: 'Rate limit reached (429). Please retry shortly.' });
          return;
        }
        res.status(500).json({ detail: readableMsg });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    },
  );

  // OpenAI-compatible chat completions endpoint (stateless single turn + delete)
  app.post('/v1/chat/completions', requireApiOrAdminAuth, async (req, res) => {
    const body = (req.body || {}) as {
      model?: string;
      messages?: Array<{
        role?: string;
        content?:
          | string
          | Array<{
              type?: string;
              text?: string;
              image_url?: string | { url?: string };
            }>;
      }>;
      stream?: boolean;
      response_format?: {
        type?: string;
        json_schema?: { schema?: unknown };
      };
      reasoning_effort?: string;
    };

    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
      res.status(400).json({
        error: { message: 'Field "messages" must be a non-empty array.', type: 'invalid_request_error' },
      });
      return;
    }

    const activeCookies = await getActiveCookies();
    if (!activeCookies) {
      res.status(503).json({
        error: {
          message: 'No Google session cookies configured in Cookie Admin.',
          type: 'service_unavailable',
        },
      });
      return;
    }

    const tempDir = path.join(os.tmpdir(), `gemini_gw_oai_${crypto.randomUUID()}`);
    try {
      await fs.mkdir(tempDir, { recursive: true });

      const promptSegments: string[] = [];
      const stagedImages: UploadedImageInput[] = [];
      let imgCounter = 0;

      for (const msg of messages) {
        const roleLabel = (msg.role || 'user').toUpperCase();
        if (typeof msg.content === 'string') {
          if (msg.content.trim()) {
            promptSegments.push(messages.length === 1 && roleLabel === 'USER' ? msg.content.trim() : `${roleLabel}: ${msg.content.trim()}`);
          }
          continue;
        }
        if (Array.isArray(msg.content)) {
          const textBits: string[] = [];
          for (const part of msg.content) {
            if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
              textBits.push(part.text.trim());
            } else if (part?.type === 'image_url' && part.image_url) {
              const urlVal =
                typeof part.image_url === 'string' ? part.image_url : part.image_url.url || '';
              if (urlVal) {
                imgCounter += 1;
                stagedImages.push(await resolveImageUrlToInput(urlVal, imgCounter, tempDir));
              }
            }
          }
          if (textBits.length > 0) {
            const joined = textBits.join('\n');
            promptSegments.push(messages.length === 1 && roleLabel === 'USER' ? joined : `${roleLabel}: ${joined}`);
          }
        }
      }

      const fullPrompt = promptSegments.join('\n\n').trim();
      if (!fullPrompt) {
        res.status(400).json({
          error: { message: 'Messages contain no text prompt.', type: 'invalid_request_error' },
        });
        return;
      }

      const totalBytes = stagedImages.reduce((s, img) => s + img.buffer.byteLength, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        res.status(413).json({
          error: { message: 'Total image payload exceeds 4.5 MB limit.', type: 'invalid_request_error' },
        });
        return;
      }

      const requestedModel = (body.model || 'gemini-auto').trim();
      const jsonMode =
        body.response_format?.type === 'json_object' ||
        body.response_format?.type === 'json_schema';
      const jsonSchema = body.response_format?.json_schema?.schema;
      const extendedThinking =
        body.reasoning_effort === 'high' || requestedModel.toLowerCase().includes('thinking');

      const result = await generateWithGeminiCookies({
        credentials: toCookieInput(activeCookies),
        prompt: fullPrompt,
        files: stagedImages,
        requestedModel,
        extendedThinking,
        jsonMode,
        jsonSchema,
        maxRetries: 3,
      });

      await persistRotatedIfNeeded(activeCookies, result.rotatedCookies);

      const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const promptTokens = estimateTokens(fullPrompt);
      const completionTokens = estimateTokens(result.text);

      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const firstChunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: result.model,
          choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }],
        };
        const endChunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: result.model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        };
        res.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
        res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      res.json({
        id: completionId,
        object: 'chat.completion',
        created,
        model: result.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: result.text,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    } catch (err) {
      const status = err instanceof GeminiWebError ? err.statusCode : 500;
      const msg = (err as Error).message || 'Chat completion failed.';
      res.status(status).json({
        error: {
          message: msg,
          type: err instanceof GeminiWebError ? err.code : 'server_error',
        },
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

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
