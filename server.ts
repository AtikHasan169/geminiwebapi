import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { MongoClient } from 'mongodb';
import multer from 'multer';
import {
  buildPublicModelList,
  cleanSingleCookieValue,
  discoverGeminiAccountModels,
  GeminiWebError,
  generateWithGeminiCookies,
  normalizeThinkingMode,
  parseCookieHeaderString,
  prewarmGeminiSession,
  rotateGoogleSessionCookies,
  sanitizeAuthUser,
  THINKING_MODES_CATALOG,
  type CookieCredentialsInput,
  type PublicModelInfo,
  type ThinkingMode,
  type UploadedImageInput,
} from './geminiWebClient.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SESSION_COOKIE_NAME = 'gateway_session';
const SESSION_TTL_SECONDS = 60 * 60 * 12;
const IS_VERCEL = Boolean(process.env.VERCEL);
const MAX_TOTAL_BYTES = IS_VERCEL ? 4_500_000 : 20_000_000;
const MAX_SINGLE_FILE_BYTES = IS_VERCEL ? 4_000_000 : 20_000_000;
const formatMbLimit = (bytes: number): string => {
  const mb = bytes / 1_000_000;
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
};
const MAX_TOTAL_LIMIT_LABEL = formatMbLimit(MAX_TOTAL_BYTES);
const MAX_SINGLE_FILE_LIMIT_LABEL = formatMbLimit(MAX_SINGLE_FILE_BYTES);
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

const EPHEMERAL_SECRET = crypto.randomBytes(32).toString('hex');
const COOKIE_SALT = 'gemini-gateway-cookie-store-v1';
const MONGO_DOC_ID = 'active_session';
const MONGO_COLLECTION = 'cookie_sessions';
const MONGO_USAGE_DOC_ID = 'gateway_usage_state';
const MONGO_USAGE_COLLECTION = 'usage_limits';

type CookieMode = 'header' | 'pair';
type StorageBackend = 'mongodb' | 'file' | 'env' | 'none';

interface StoredCookies {
  mode: CookieMode;
  cookie_header?: string;
  secure_1psid: string;
  secure_1psidts: string;
  auth_user: string;
  updated_at: string;
  last_refreshed_at?: string;
}

interface MongoSessionDocument {
  _id: string;
  encrypted_payload: string;
  mode: CookieMode;
  auth_user: string;
  fingerprint: string;
  updated_at: string;
  last_refreshed_at: string;
}

interface ModelLimitRule {
  rpmLimit: number;
  rpdLimit: number;
}

interface UsageLimitsConfig {
  enabled: boolean;
  rpmLimit: number;
  rpdLimit: number;
  tpmLimit: number;
  tpdLimit: number;
  modelLimits: Record<string, ModelLimitRule>;
}

interface StoredModelUsage {
  modelId: string;
  requestsThisMinute: number;
  requestsToday: number;
  promptTokensToday: number;
  completionTokensToday: number;
  reasoningTokensToday: number;
  totalTokensToday: number;
  totalRequestsAllTime: number;
  lastUsedAt: string | null;
}

interface StoredUsageState {
  config: UsageLimitsConfig;
  updatedAt: string | null;
  dayUtc: string;
  minuteSlot: number;
  global: {
    requestsThisMinute: number;
    requestsToday: number;
    tokensThisMinute: number;
    tokensToday: number;
    totalRequestsAllTime: number;
  };
  models: Record<string, StoredModelUsage>;
}

interface MongoUsageDocument {
  _id: string;
  state: StoredUsageState;
  updated_at: string;
}

const DEFAULT_MODEL_LIMITS: Record<string, ModelLimitRule> = {
  'gemini-3.6-flash': { rpmLimit: 30, rpdLimit: 500 },
  'gemini-3.5-flash-lite': { rpmLimit: 60, rpdLimit: 1000 },
  'gemini-4-hydrogen': { rpmLimit: 30, rpdLimit: 500 },
  'gemini-4-neon': { rpmLimit: 15, rpdLimit: 150 },
  'gemini-4-carbon': { rpmLimit: 10, rpdLimit: 100 },
  'gemini-2.5-flash': { rpmLimit: 30, rpdLimit: 500 },
  'gemini-2.5-pro': { rpmLimit: 15, rpdLimit: 150 },
  'gemini-2.5-flash-thinking': { rpmLimit: 15, rpdLimit: 200 },
  'gemini-3.0-flash': { rpmLimit: 30, rpdLimit: 500 },
  'gemini-3.0-pro': { rpmLimit: 15, rpdLimit: 150 },
  'gemini-3.0-flash-thinking': { rpmLimit: 15, rpdLimit: 200 },
  'gemini-deep-research': { rpmLimit: 5, rpdLimit: 50 },
};

let memoryCookieStore: StoredCookies | null = null;
let memoryStorageBackend: StorageBackend = 'none';
let cachedModelsEntry: {
  fingerprint: string;
  fetchedAt: number;
  models: PublicModelInfo[];
} | null = null;

let usageMemoryState: StoredUsageState | null = null;
let usageStorageBackend: 'mongodb' | 'file' = 'file';

let mongoClient: MongoClient | null = null;
let mongoClientUri = '';
let lastMongoConnected = false;
let lastMongoError: string | null = null;

function cleanEnvValue(raw?: string): string {
  let val = (raw || '').trim();
  if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

function getAppPassword(): string {
  for (const key of ['APP_PASSWORD', 'ADMIN_PASSWORD', 'GATEWAY_PASSWORD', 'VITE_APP_PASSWORD']) {
    const val = cleanEnvValue(process.env[key]);
    if (val) return val;
  }
  return '';
}

function isAuthRequired(): boolean {
  return getAppPassword().length > 0;
}

function getSecretMaterial(): string {
  for (const key of [
    'COOKIE_ENCRYPTION_SECRET',
    'SESSION_SECRET',
    'APP_PASSWORD',
    'ADMIN_PASSWORD',
    'GATEWAY_PASSWORD',
    'VITE_APP_PASSWORD',
  ]) {
    const val = cleanEnvValue(process.env[key]);
    if (val) return val;
  }
  return EPHEMERAL_SECRET;
}

function getSigningKey(): string {
  const explicit = cleanEnvValue(process.env.SESSION_SECRET);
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
  const configured = cleanEnvValue(process.env.COOKIE_STORE_PATH);
  if (configured) return configured;
  const railwayVol = cleanEnvValue(process.env.RAILWAY_VOLUME_MOUNT_PATH);
  if (railwayVol) return path.join(railwayVol, 'gemini_cookie_store.enc');
  return path.join(os.tmpdir(), 'gemini_cookie_store.enc');
}

function getUsageStorePath(): string {
  const configured = cleanEnvValue(process.env.USAGE_STORE_PATH);
  if (configured) return configured;
  const railwayVol = cleanEnvValue(process.env.RAILWAY_VOLUME_MOUNT_PATH);
  if (railwayVol) return path.join(railwayVol, 'gemini_usage_store.json');
  return path.join(os.tmpdir(), 'gemini_usage_store.json');
}

let cachedDerivedKeyMaterial = '';
let cachedDerivedKeyBuf: Buffer | null = null;

function deriveEncryptionKey(): Buffer {
  const material = getSecretMaterial();
  if (cachedDerivedKeyBuf && cachedDerivedKeyMaterial === material) {
    return cachedDerivedKeyBuf;
  }
  const derived = crypto.pbkdf2Sync(material, COOKIE_SALT, 200_000, 32, 'sha256');
  cachedDerivedKeyMaterial = material;
  cachedDerivedKeyBuf = derived;
  return derived;
}

function encryptStd1Token(plaintext: Buffer): string {
  const key = deriveEncryptionKey();
  const nonce = crypto.randomBytes(16);
  const blocks = Math.floor(plaintext.length / 32) + 1;
  const streamChunks: Buffer[] = [];
  for (let idx = 0; idx < blocks; idx++) {
    const idxBuf = Buffer.alloc(4);
    idxBuf.writeUInt32BE(idx, 0);
    streamChunks.push(
      crypto.createHash('sha256').update(Buffer.concat([key, nonce, idxBuf])).digest(),
    );
  }
  const stream = Buffer.concat(streamChunks).subarray(0, plaintext.length);
  const cipher = Buffer.alloc(plaintext.length);
  for (let i = 0; i < plaintext.length; i++) {
    cipher[i] = plaintext[i] ^ stream[i];
  }
  const mac = crypto
    .createHmac('sha256', key)
    .update(Buffer.concat([nonce, cipher]))
    .digest();
  return 'STD1:' + Buffer.concat([nonce, mac, cipher]).toString('base64url');
}

function decryptStd1Token(tokenStr: string): Buffer {
  const key = deriveEncryptionKey();
  const raw = Buffer.from(tokenStr.slice(5), 'base64url');
  if (raw.length < 48) {
    throw new Error('Corrupted STD1 cookie store payload.');
  }
  const nonce = raw.subarray(0, 16);
  const mac = raw.subarray(16, 48);
  const cipher = raw.subarray(48);
  const expectedMac = crypto
    .createHmac('sha256', key)
    .update(Buffer.concat([nonce, cipher]))
    .digest();
  if (mac.length !== expectedMac.length || !crypto.timingSafeEqual(mac, expectedMac)) {
    throw new Error('Cookie store signature mismatch.');
  }
  const blocks = Math.floor(cipher.length / 32) + 1;
  const streamChunks: Buffer[] = [];
  for (let idx = 0; idx < blocks; idx++) {
    const idxBuf = Buffer.alloc(4);
    idxBuf.writeUInt32BE(idx, 0);
    streamChunks.push(
      crypto.createHash('sha256').update(Buffer.concat([key, nonce, idxBuf])).digest(),
    );
  }
  const stream = Buffer.concat(streamChunks).subarray(0, cipher.length);
  const plain = Buffer.alloc(cipher.length);
  for (let i = 0; i < cipher.length; i++) {
    plain[i] = cipher[i] ^ stream[i];
  }
  return plain;
}

function getMongoUri(): string {
  for (const key of ['MONGODB_URI', 'MONGO_URI', 'MONGODB_URL']) {
    const val = cleanEnvValue(process.env[key]);
    if (val) return val;
  }
  return '';
}

function getMongoDbName(uri = ''): string {
  const explicit =
    cleanEnvValue(process.env.MONGODB_DB_NAME) || cleanEnvValue(process.env.MONGODB_DATABASE);
  if (explicit) return explicit;
  const targetUri = uri || getMongoUri();
  if (targetUri) {
    try {
      const parsed = new URL(targetUri);
      const pathDb = (parsed.pathname || '').replace(/^\/+/, '').split('/')[0]?.trim();
      if (pathDb) return pathDb;
    } catch {
      // Ignore URL parse error
    }
  }
  return 'gemini_gateway';
}

async function getMongoDb() {
  const uri = getMongoUri();
  if (!uri) {
    lastMongoConnected = false;
    lastMongoError = null;
    return null;
  }
  try {
    if (!mongoClient || mongoClientUri !== uri) {
      if (mongoClient) {
        await mongoClient.close().catch(() => {});
      }
      mongoClient = new MongoClient(uri, {
        serverSelectionTimeoutMS: 3500,
        connectTimeoutMS: 3500,
        socketTimeoutMS: 5000,
      });
      mongoClientUri = uri;
      await mongoClient.connect();
    }
    const db = mongoClient.db(getMongoDbName(uri));
    lastMongoConnected = true;
    lastMongoError = null;
    return db;
  } catch (err) {
    lastMongoConnected = false;
    lastMongoError = ((err as Error).message || 'MongoDB connection failed').slice(0, 180);
    return null;
  }
}

async function getMongoCollection() {
  const db = await getMongoDb();
  if (!db) return null;
  return db.collection<MongoSessionDocument>(MONGO_COLLECTION);
}

async function getMongoUsageCollection() {
  const db = await getMongoDb();
  if (!db) return null;
  return db.collection<MongoUsageDocument>(MONGO_USAGE_COLLECTION);
}

async function checkMongoConnection(): Promise<boolean> {
  const db = await getMongoDb();
  if (!db) return false;
  try {
    await db.command({ ping: 1 });
    lastMongoConnected = true;
    lastMongoError = null;
    return true;
  } catch (err) {
    lastMongoConnected = false;
    lastMongoError = ((err as Error).message || 'MongoDB ping failed').slice(0, 180);
    return false;
  }
}

// ============================================================================
// Gateway Usage Limits & Per-Model Quota Tracking (MongoDB + Local Disk)
// ============================================================================

function getDefaultLimitForModel(modelId: string): ModelLimitRule {
  const key = (modelId || '').trim().toLowerCase();
  if (DEFAULT_MODEL_LIMITS[key]) {
    return { ...DEFAULT_MODEL_LIMITS[key] };
  }
  if (key.includes('research') || key.includes('deep')) {
    return { rpmLimit: 5, rpdLimit: 50 };
  }
  if (key.includes('pro') || key.includes('thinking')) {
    return { rpmLimit: 15, rpdLimit: 150 };
  }
  return { rpmLimit: 30, rpdLimit: 500 };
}

function getCurrentDayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function getCurrentMinuteSlot(): number {
  return Math.floor(Date.now() / 60_000);
}

function computeWindowTimers(): {
  minuteResetSeconds: number;
  dayResetSeconds: number;
  currentDayUtc: string;
} {
  const now = new Date();
  const minuteResetSeconds = Math.max(1, 60 - now.getUTCSeconds());
  const secondsSinceMidnight =
    now.getUTCHours() * 3600 + now.getUTCMinutes() * 60 + now.getUTCSeconds();
  const dayResetSeconds = Math.max(1, 86400 - secondsSinceMidnight);
  return {
    minuteResetSeconds,
    dayResetSeconds,
    currentDayUtc: now.toISOString().slice(0, 10),
  };
}

function buildDefaultUsageState(): StoredUsageState {
  const modelLimits: Record<string, ModelLimitRule> = {};
  for (const [k, v] of Object.entries(DEFAULT_MODEL_LIMITS)) {
    modelLimits[k] = { ...v };
  }
  return {
    config: {
      enabled: true,
      rpmLimit: Number(process.env.RATE_LIMIT_RPM) || 60,
      rpdLimit: Number(process.env.RATE_LIMIT_RPD) || 1500,
      tpmLimit: Number(process.env.RATE_LIMIT_TPM) || 250000,
      tpdLimit: Number(process.env.RATE_LIMIT_TPD) || 2000000,
      modelLimits,
    },
    updatedAt: null,
    dayUtc: getCurrentDayUtc(),
    minuteSlot: getCurrentMinuteSlot(),
    global: {
      requestsThisMinute: 0,
      requestsToday: 0,
      tokensThisMinute: 0,
      tokensToday: 0,
      totalRequestsAllTime: 0,
    },
    models: {},
  };
}

function rollUsageWindows(state: StoredUsageState): boolean {
  const dayStr = getCurrentDayUtc();
  const minSlot = getCurrentMinuteSlot();
  let changed = false;

  if (!state.config) {
    state.config = buildDefaultUsageState().config;
  }
  if (!state.config.modelLimits) {
    state.config.modelLimits = {};
  }
  for (const [mid, mdef] of Object.entries(DEFAULT_MODEL_LIMITS)) {
    if (!state.config.modelLimits[mid]) {
      state.config.modelLimits[mid] = { ...mdef };
    }
  }
  if (!state.global) {
    state.global = {
      requestsThisMinute: 0,
      requestsToday: 0,
      tokensThisMinute: 0,
      tokensToday: 0,
      totalRequestsAllTime: 0,
    };
  }
  if (!state.models) {
    state.models = {};
  }

  if (state.dayUtc !== dayStr) {
    state.dayUtc = dayStr;
    state.minuteSlot = minSlot;
    state.global.requestsToday = 0;
    state.global.tokensToday = 0;
    state.global.requestsThisMinute = 0;
    state.global.tokensThisMinute = 0;
    for (const mrec of Object.values(state.models)) {
      mrec.requestsToday = 0;
      mrec.requestsThisMinute = 0;
      mrec.promptTokensToday = 0;
      mrec.completionTokensToday = 0;
      mrec.reasoningTokensToday = 0;
      mrec.totalTokensToday = 0;
    }
    changed = true;
  } else if (state.minuteSlot !== minSlot) {
    state.minuteSlot = minSlot;
    state.global.requestsThisMinute = 0;
    state.global.tokensThisMinute = 0;
    for (const mrec of Object.values(state.models)) {
      mrec.requestsThisMinute = 0;
    }
    changed = true;
  }
  return changed;
}

async function loadUsageState(): Promise<StoredUsageState> {
  if (usageMemoryState) {
    rollUsageWindows(usageMemoryState);
    return usageMemoryState;
  }

  const coll = await getMongoUsageCollection();
  if (coll) {
    try {
      const doc = await coll.findOne({ _id: MONGO_USAGE_DOC_ID });
      lastMongoConnected = true;
      lastMongoError = null;
      if (doc?.state && typeof doc.state === 'object') {
        rollUsageWindows(doc.state);
        usageMemoryState = doc.state;
        usageStorageBackend = 'mongodb';
        return usageMemoryState;
      }
      usageStorageBackend = 'mongodb';
    } catch (err) {
      lastMongoConnected = false;
      lastMongoError = ((err as Error).message || 'MongoDB usage read failed').slice(0, 180);
    }
  }

  try {
    const raw = await fs.readFile(getUsageStorePath(), 'utf8');
    const parsed = JSON.parse(raw) as StoredUsageState;
    if (parsed && typeof parsed === 'object' && parsed.config) {
      rollUsageWindows(parsed);
      usageMemoryState = parsed;
      if (usageStorageBackend !== 'mongodb') {
        usageStorageBackend = 'file';
      }
      return usageMemoryState;
    }
  } catch {
    // Ignore missing file
  }

  usageMemoryState = buildDefaultUsageState();
  usageStorageBackend = (await checkMongoConnection()) ? 'mongodb' : 'file';
  return usageMemoryState;
}

async function persistUsageState(state: StoredUsageState): Promise<'mongodb' | 'file'> {
  usageMemoryState = state;
  let savedMongo = false;
  const coll = await getMongoUsageCollection();
  if (coll) {
    try {
      await coll.updateOne(
        { _id: MONGO_USAGE_DOC_ID },
        {
          $set: {
            state,
            updated_at: new Date().toISOString(),
          },
        },
        { upsert: true },
      );
      savedMongo = true;
      lastMongoConnected = true;
      lastMongoError = null;
    } catch (err) {
      lastMongoConnected = false;
      lastMongoError = ((err as Error).message || 'MongoDB usage write failed').slice(0, 180);
    }
  }

  try {
    const storePath = getUsageStorePath();
    await fs.mkdir(path.dirname(storePath), { recursive: true });
    await fs.writeFile(storePath, JSON.stringify(state), 'utf8');
  } catch {
    // Ignore local disk write error
  }

  usageStorageBackend = savedMongo ? 'mongodb' : 'file';
  return usageStorageBackend;
}

function ensureModelEntry(
  state: StoredUsageState,
  modelId: string,
): { entry: StoredModelUsage; rule: ModelLimitRule } {
  const mid = (modelId || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
  if (!state.config.modelLimits[mid]) {
    state.config.modelLimits[mid] = getDefaultLimitForModel(mid);
  }
  const rule = {
    rpmLimit: Math.max(0, Number(state.config.modelLimits[mid].rpmLimit ?? 30)),
    rpdLimit: Math.max(0, Number(state.config.modelLimits[mid].rpdLimit ?? 500)),
  };

  if (!state.models[mid]) {
    state.models[mid] = {
      modelId: mid,
      requestsThisMinute: 0,
      requestsToday: 0,
      promptTokensToday: 0,
      completionTokensToday: 0,
      reasoningTokensToday: 0,
      totalTokensToday: 0,
      totalRequestsAllTime: 0,
      lastUsedAt: null,
    };
  }
  return { entry: state.models[mid], rule };
}

async function getUsageSnapshot(modelIds?: string[]) {
  const state = await loadUsageState();
  const knownIds = new Set<string>(Object.keys(DEFAULT_MODEL_LIMITS));
  for (const mid of modelIds || []) {
    if (mid) knownIds.add(mid);
  }
  for (const mid of Object.keys(state.models)) {
    if (mid) knownIds.add(mid);
  }

  const modelsOut: Record<
    string,
    StoredModelUsage & { rpmLimit: number; rpdLimit: number }
  > = {};
  for (const mid of knownIds) {
    const { entry, rule } = ensureModelEntry(state, mid);
    modelsOut[mid] = {
      modelId: mid,
      requestsThisMinute: Number(entry.requestsThisMinute || 0),
      requestsToday: Number(entry.requestsToday || 0),
      rpmLimit: rule.rpmLimit,
      rpdLimit: rule.rpdLimit,
      promptTokensToday: Number(entry.promptTokensToday || 0),
      completionTokensToday: Number(entry.completionTokensToday || 0),
      reasoningTokensToday: Number(entry.reasoningTokensToday || 0),
      totalTokensToday: Number(entry.totalTokensToday || 0),
      totalRequestsAllTime: Number(entry.totalRequestsAllTime || 0),
      lastUsedAt: entry.lastUsedAt || null,
    };
  }

  const windowTimers = computeWindowTimers();
  return {
    config: {
      enabled: Boolean(state.config.enabled),
      rpmLimit: Number(state.config.rpmLimit || 60),
      rpdLimit: Number(state.config.rpdLimit || 1500),
      tpmLimit: Number(state.config.tpmLimit || 250000),
      tpdLimit: Number(state.config.tpdLimit || 2000000),
      modelLimits: Object.fromEntries(
        Object.entries(modelsOut).map(([mid, m]) => [
          mid,
          { rpmLimit: m.rpmLimit, rpdLimit: m.rpdLimit },
        ]),
      ),
    },
    storageBackend: usageStorageBackend,
    updatedAt: state.updatedAt,
    window: windowTimers,
    global: {
      requestsThisMinute: Number(state.global.requestsThisMinute || 0),
      requestsToday: Number(state.global.requestsToday || 0),
      tokensThisMinute: Number(state.global.tokensThisMinute || 0),
      tokensToday: Number(state.global.tokensToday || 0),
      totalRequestsAllTime: Number(state.global.totalRequestsAllTime || 0),
    },
    models: modelsOut,
  };
}

async function buildRateLimitHeaders(
  modelId: string,
  retryAfter?: number,
): Promise<Record<string, string>> {
  const state = await loadUsageState();
  const { entry, rule } = ensureModelEntry(state, modelId);
  const { minuteResetSeconds, dayResetSeconds } = computeWindowTimers();
  const cfg = state.config;
  const g = state.global;

  const gRpd = Math.max(0, Number(cfg.rpdLimit || 1500));
  const gRpm = Math.max(0, Number(cfg.rpmLimit || 60));
  const gTpd = Math.max(0, Number(cfg.tpdLimit || 2000000));
  const mRpd = Math.max(0, rule.rpdLimit);
  const mRpm = Math.max(0, rule.rpmLimit);

  const remGDay = gRpd > 0 ? Math.max(0, gRpd - Number(g.requestsToday || 0)) : 999999;
  const remGMin = gRpm > 0 ? Math.max(0, gRpm - Number(g.requestsThisMinute || 0)) : 999999;
  const remMDay = mRpd > 0 ? Math.max(0, mRpd - Number(entry.requestsToday || 0)) : 999999;
  const remMMin = mRpm > 0 ? Math.max(0, mRpm - Number(entry.requestsThisMinute || 0)) : 999999;
  const remTok = gTpd > 0 ? Math.max(0, gTpd - Number(g.tokensToday || 0)) : 999999;

  const effLimitReq = mRpd > 0 ? mRpd : gRpd;
  const effRemReq = Math.min(remGDay, remMDay, remGMin, remMMin);

  const headers: Record<string, string> = {
    'X-RateLimit-Limit-Requests': String(effLimitReq),
    'X-RateLimit-Remaining-Requests': String(Math.max(0, effRemReq)),
    'X-RateLimit-Reset-Requests': `${minuteResetSeconds}s`,
    'X-RateLimit-Limit-Tokens': String(gTpd),
    'X-RateLimit-Remaining-Tokens': String(Math.max(0, remTok)),
    'X-RateLimit-Reset-Tokens': `${dayResetSeconds}s`,
    'X-RateLimit-Model': modelId,
    'X-RateLimit-Model-Limit-Day': String(mRpd),
    'X-RateLimit-Model-Remaining-Day': String(Math.max(0, remMDay)),
    'X-RateLimit-Model-Limit-RPM': String(mRpm),
    'X-RateLimit-Model-Remaining-RPM': String(Math.max(0, remMMin)),
  };
  if (retryAfter && retryAfter > 0) {
    headers['Retry-After'] = String(retryAfter);
  }
  return headers;
}

function applyHeadersToRes(res: Response, headers: Record<string, string>) {
  for (const [k, v] of Object.entries(headers)) {
    res.setHeader(k, v);
  }
}

async function checkAndReserveUsage(
  modelId: string,
  estimatedPromptTokens = 0,
): Promise<{
  allowed: boolean;
  errorInfo?: { message: string; retryAfter: number; scope: string };
  headers: Record<string, string>;
}> {
  const state = await loadUsageState();
  const { entry, rule } = ensureModelEntry(state, modelId);
  const { minuteResetSeconds, dayResetSeconds } = computeWindowTimers();
  const cfg = state.config;
  const g = state.global;

  if (!cfg.enabled) {
    return { allowed: true, headers: await buildRateLimitHeaders(modelId) };
  }

  const gRpm = Number(cfg.rpmLimit || 0);
  const gRpd = Number(cfg.rpdLimit || 0);
  const gTpm = Number(cfg.tpmLimit || 0);
  const gTpd = Number(cfg.tpdLimit || 0);
  const mRpm = rule.rpmLimit;
  const mRpd = rule.rpdLimit;

  if (gRpm > 0 && Number(g.requestsThisMinute || 0) >= gRpm) {
    const message = `Gateway RPM rate limit exceeded (${gRpm} requests/min). Retry in ${minuteResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: minuteResetSeconds, scope: 'gateway_rpm' },
      headers: await buildRateLimitHeaders(modelId, minuteResetSeconds),
    };
  }
  if (gRpd > 0 && Number(g.requestsToday || 0) >= gRpd) {
    const message = `Gateway daily request quota exceeded (${gRpd} requests/day). Resets in ${dayResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: dayResetSeconds, scope: 'gateway_rpd' },
      headers: await buildRateLimitHeaders(modelId, dayResetSeconds),
    };
  }
  if (mRpm > 0 && Number(entry.requestsThisMinute || 0) >= mRpm) {
    const message = `Model '${modelId}' RPM limit exceeded (${mRpm} requests/min). Retry in ${minuteResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: minuteResetSeconds, scope: 'model_rpm' },
      headers: await buildRateLimitHeaders(modelId, minuteResetSeconds),
    };
  }
  if (mRpd > 0 && Number(entry.requestsToday || 0) >= mRpd) {
    const message = `Model '${modelId}' daily quota exceeded (${mRpd} requests/day). Resets in ${dayResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: dayResetSeconds, scope: 'model_rpd' },
      headers: await buildRateLimitHeaders(modelId, dayResetSeconds),
    };
  }
  if (gTpm > 0 && Number(g.tokensThisMinute || 0) + estimatedPromptTokens > gTpm) {
    const message = `Gateway TPM token limit exceeded (${gTpm} tokens/min). Retry in ${minuteResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: minuteResetSeconds, scope: 'gateway_tpm' },
      headers: await buildRateLimitHeaders(modelId, minuteResetSeconds),
    };
  }
  if (gTpd > 0 && Number(g.tokensToday || 0) + estimatedPromptTokens > gTpd) {
    const message = `Gateway daily token quota exceeded (${gTpd} tokens/day). Resets in ${dayResetSeconds}s.`;
    return {
      allowed: false,
      errorInfo: { message, retryAfter: dayResetSeconds, scope: 'gateway_tpd' },
      headers: await buildRateLimitHeaders(modelId, dayResetSeconds),
    };
  }

  return { allowed: true, headers: await buildRateLimitHeaders(modelId) };
}

async function recordCompletedUsage(
  modelId: string,
  promptTokens: number,
  completionTokens: number,
  reasoningTokens = 0,
): Promise<Record<string, string>> {
  const state = await loadUsageState();
  const { entry } = ensureModelEntry(state, modelId);

  const pTok = Math.max(0, Math.floor(promptTokens));
  const cTok = Math.max(0, Math.floor(completionTokens));
  const rTok = Math.max(0, Math.floor(reasoningTokens));
  const totalTok = pTok + cTok + rTok;
  const nowIso = new Date().toISOString();

  state.global.requestsThisMinute = Number(state.global.requestsThisMinute || 0) + 1;
  state.global.requestsToday = Number(state.global.requestsToday || 0) + 1;
  state.global.tokensThisMinute = Number(state.global.tokensThisMinute || 0) + totalTok;
  state.global.tokensToday = Number(state.global.tokensToday || 0) + totalTok;
  state.global.totalRequestsAllTime = Number(state.global.totalRequestsAllTime || 0) + 1;

  entry.requestsThisMinute = Number(entry.requestsThisMinute || 0) + 1;
  entry.requestsToday = Number(entry.requestsToday || 0) + 1;
  entry.promptTokensToday = Number(entry.promptTokensToday || 0) + pTok;
  entry.completionTokensToday = Number(entry.completionTokensToday || 0) + cTok;
  entry.reasoningTokensToday = Number(entry.reasoningTokensToday || 0) + rTok;
  entry.totalTokensToday = Number(entry.totalTokensToday || 0) + totalTok;
  entry.totalRequestsAllTime = Number(entry.totalRequestsAllTime || 0) + 1;
  entry.lastUsedAt = nowIso;

  void persistUsageState(state).catch(() => {});
  return buildRateLimitHeaders(modelId);
}

async function updateUsageConfig(payload: Record<string, unknown>) {
  const state = await loadUsageState();
  if (typeof payload.enabled === 'boolean') {
    state.config.enabled = payload.enabled;
  }
  for (const key of ['rpmLimit', 'rpdLimit', 'tpmLimit', 'tpdLimit'] as const) {
    if (payload[key] !== undefined && payload[key] !== null) {
      const parsed = Number(payload[key]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        state.config[key] = Math.floor(parsed);
      }
    }
  }
  if (payload.modelLimits && typeof payload.modelLimits === 'object') {
    const rawMap = payload.modelLimits as Record<string, Record<string, unknown>>;
    for (const [mid, mrule] of Object.entries(rawMap)) {
      if (mrule && typeof mrule === 'object') {
        const cur = state.config.modelLimits[mid] || getDefaultLimitForModel(mid);
        const rpmVal = Number(mrule.rpmLimit ?? cur.rpmLimit);
        const rpdVal = Number(mrule.rpdLimit ?? cur.rpdLimit);
        state.config.modelLimits[mid.trim()] = {
          rpmLimit: Number.isFinite(rpmVal) && rpmVal >= 0 ? Math.floor(rpmVal) : cur.rpmLimit,
          rpdLimit: Number.isFinite(rpdVal) && rpdVal >= 0 ? Math.floor(rpdVal) : cur.rpdLimit,
        };
      }
    }
  }
  state.updatedAt = new Date().toISOString();
  await persistUsageState(state);
  return getUsageSnapshot();
}

async function resetUsageCounters() {
  const state = await loadUsageState();
  state.global.requestsThisMinute = 0;
  state.global.requestsToday = 0;
  state.global.tokensThisMinute = 0;
  state.global.tokensToday = 0;
  for (const entry of Object.values(state.models)) {
    entry.requestsThisMinute = 0;
    entry.requestsToday = 0;
    entry.promptTokensToday = 0;
    entry.completionTokensToday = 0;
    entry.reasoningTokensToday = 0;
    entry.totalTokensToday = 0;
  }
  state.updatedAt = new Date().toISOString();
  await persistUsageState(state);
  return getUsageSnapshot();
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
  last_refreshed_at?: string;
}): StoredCookies {
  const authUser = sanitizeAuthUser(input.auth_user);
  const rawHeader = (input.cookie_header || '').trim();
  const mode: CookieMode = input.mode || (rawHeader ? 'header' : 'pair');

  let psid = cleanSingleCookieValue(input.secure_1psid || '', '__Secure-1PSID');
  let psidts = cleanSingleCookieValue(input.secure_1psidts || '', '__Secure-1PSIDTS');

  if (mode === 'header' && rawHeader) {
    const parsed = parseCookieHeaderString(rawHeader);
    psid = parsed.get('__Secure-1PSID') || psid;
    psidts = parsed.get('__Secure-1PSIDTS') || psidts;
  }

  const nowIso = new Date().toISOString();
  return {
    mode,
    cookie_header: mode === 'header' ? rawHeader : undefined,
    secure_1psid: psid,
    secure_1psidts: psidts,
    auth_user: authUser,
    updated_at: input.updated_at || nowIso,
    last_refreshed_at: input.last_refreshed_at || input.updated_at || nowIso,
  };
}

async function loadCookiesFromMongo(): Promise<StoredCookies | null> {
  const coll = await getMongoCollection();
  if (!coll) return null;
  try {
    const doc = await coll.findOne({ _id: MONGO_DOC_ID });
    lastMongoConnected = true;
    lastMongoError = null;
    if (!doc || typeof doc.encrypted_payload !== 'string') return null;
    const tokenStr = doc.encrypted_payload.trim();
    if (!tokenStr.startsWith('STD1:')) return null;
    const decrypted = decryptStd1Token(tokenStr).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<StoredCookies>;
    const normalized = normalizeCookieRecord(parsed);
    if (normalized.secure_1psid) {
      return normalized;
    }
  } catch (err) {
    lastMongoConnected = false;
    lastMongoError = ((err as Error).message || 'MongoDB read failed').slice(0, 180);
  }
  return null;
}

async function saveCookiesToMongo(record: StoredCookies, tokenStr: string): Promise<boolean> {
  const coll = await getMongoCollection();
  if (!coll) return false;
  try {
    const fingerprint = computeFingerprint(record.secure_1psid, record.auth_user);
    await coll.updateOne(
      { _id: MONGO_DOC_ID },
      {
        $set: {
          encrypted_payload: tokenStr,
          mode: record.mode,
          auth_user: record.auth_user,
          fingerprint,
          updated_at: record.updated_at,
          last_refreshed_at: record.last_refreshed_at || record.updated_at,
        },
      },
      { upsert: true },
    );
    lastMongoConnected = true;
    lastMongoError = null;
    return true;
  } catch (err) {
    lastMongoConnected = false;
    lastMongoError = ((err as Error).message || 'MongoDB write failed').slice(0, 180);
    return false;
  }
}

async function clearCookiesFromMongo(): Promise<void> {
  const coll = await getMongoCollection();
  if (!coll) return;
  try {
    await coll.deleteOne({ _id: MONGO_DOC_ID });
    lastMongoConnected = true;
    lastMongoError = null;
  } catch (err) {
    lastMongoConnected = false;
    lastMongoError = ((err as Error).message || 'MongoDB delete failed').slice(0, 180);
  }
}

async function loadCookiesFromDisk(): Promise<StoredCookies | null> {
  const storePath = getCookieStorePath();
  try {
    const raw = await fs.readFile(storePath);
    const asText = raw.toString('utf8').trim();
    if (asText.startsWith('STD1:')) {
      const decrypted = decryptStd1Token(asText).toString('utf8');
      const parsed = JSON.parse(decrypted) as Partial<StoredCookies>;
      const normalized = normalizeCookieRecord(parsed);
      if (normalized.secure_1psid) return normalized;
      return null;
    }
    if (raw.length < 29) return null;
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', deriveEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<StoredCookies>;
    const normalized = normalizeCookieRecord(parsed);
    if (normalized.secure_1psid) {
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
  updated_at?: string;
  last_refreshed_at?: string;
}): Promise<StoredCookies> {
  const nowIso = new Date().toISOString();
  const record = normalizeCookieRecord({
    ...input,
    updated_at: input.updated_at || nowIso,
    last_refreshed_at: input.last_refreshed_at || nowIso,
  });
  const plaintext = Buffer.from(JSON.stringify(record), 'utf8');
  const tokenStr = encryptStd1Token(plaintext);

  const savedMongo = await saveCookiesToMongo(record, tokenStr);

  const storePath = getCookieStorePath();
  await fs.mkdir(path.dirname(storePath), { recursive: true }).catch(() => {});
  await fs.writeFile(storePath, Buffer.from(tokenStr, 'utf8'), { mode: 0o600 }).catch(() => {});

  memoryCookieStore = record;
  memoryStorageBackend = savedMongo ? 'mongodb' : 'file';
  cachedModelsEntry = null;
  return record;
}

async function clearEncryptedCookies(): Promise<void> {
  memoryCookieStore = null;
  memoryStorageBackend = 'none';
  cachedModelsEntry = null;
  await clearCookiesFromMongo();
  await fs.rm(getCookieStorePath(), { force: true }).catch(() => {});
}

async function getActiveCookies(): Promise<{
  mode: CookieMode;
  cookieHeader?: string;
  psid: string;
  psidts: string;
  authUser: string;
  source: 'admin_store' | 'env';
  storageBackend: StorageBackend;
  updatedAt: string | null;
  lastRefreshedAt: string | null;
  fingerprint: string;
} | null> {
  if (!memoryCookieStore) {
    const mongoRecord = await loadCookiesFromMongo();
    if (mongoRecord) {
      memoryCookieStore = mongoRecord;
      memoryStorageBackend = 'mongodb';
    } else {
      const diskRecord = await loadCookiesFromDisk();
      if (diskRecord) {
        memoryCookieStore = diskRecord;
        memoryStorageBackend = 'file';
      }
    }
  }
  if (memoryCookieStore) {
    return {
      mode: memoryCookieStore.mode,
      cookieHeader: memoryCookieStore.cookie_header,
      psid: memoryCookieStore.secure_1psid,
      psidts: memoryCookieStore.secure_1psidts,
      authUser: memoryCookieStore.auth_user,
      source: 'admin_store',
      storageBackend: memoryStorageBackend === 'mongodb' ? 'mongodb' : 'file',
      updatedAt: memoryCookieStore.updated_at,
      lastRefreshedAt: memoryCookieStore.last_refreshed_at || memoryCookieStore.updated_at,
      fingerprint: computeFingerprint(memoryCookieStore.secure_1psid, memoryCookieStore.auth_user),
    };
  }

  const envHeader = cleanEnvValue(process.env.GEMINI_COOKIES || process.env.GEMINI_COOKIE_HEADER);
  const envAuthUser = sanitizeAuthUser(
    process.env.GEMINI_AUTH_USER || process.env.GEMINI_ACCOUNT_INDEX,
  );
  if (envHeader) {
    const parsed = parseCookieHeaderString(envHeader);
    const psid =
      parsed.get('__Secure-1PSID') ||
      cleanSingleCookieValue(
        process.env.GEMINI_SECURE_1PSID || process.env.GEMINI_COOKIE_1PSID || '',
        '__Secure-1PSID',
      );
    const psidts =
      parsed.get('__Secure-1PSIDTS') ||
      cleanSingleCookieValue(
        process.env.GEMINI_SECURE_1PSIDTS || process.env.GEMINI_COOKIE_1PSIDTS || '',
        '__Secure-1PSIDTS',
      );
    if (psid) {
      return {
        mode: 'header',
        cookieHeader: envHeader,
        psid,
        psidts,
        authUser: envAuthUser,
        source: 'env',
        storageBackend: 'env',
        updatedAt: null,
        lastRefreshedAt: null,
        fingerprint: computeFingerprint(psid, envAuthUser),
      };
    }
  }

  const envPsid = cleanSingleCookieValue(
    process.env.GEMINI_SECURE_1PSID || process.env.GEMINI_COOKIE_1PSID || '',
    '__Secure-1PSID',
  );
  const envPsidts = cleanSingleCookieValue(
    process.env.GEMINI_SECURE_1PSIDTS || process.env.GEMINI_COOKIE_1PSIDTS || '',
    '__Secure-1PSIDTS',
  );
  if (envPsid) {
    return {
      mode: 'pair',
      psid: envPsid,
      psidts: envPsidts,
      authUser: envAuthUser,
      source: 'env',
      storageBackend: 'env',
      updatedAt: null,
      lastRefreshedAt: null,
      fingerprint: computeFingerprint(envPsid, envAuthUser),
    };
  }
  return null;
}

function hasEnvFallbackCookies(): boolean {
  if (cleanEnvValue(process.env.GEMINI_COOKIES || process.env.GEMINI_COOKIE_HEADER)) return true;
  return Boolean(
    cleanSingleCookieValue(
      process.env.GEMINI_SECURE_1PSID || process.env.GEMINI_COOKIE_1PSID || '',
      '__Secure-1PSID',
    ),
  );
}

async function getCookieStatus() {
  const mongoConfigured = Boolean(getMongoUri());
  const active = await getActiveCookies();
  const mongoConnected = mongoConfigured ? await checkMongoConnection() : false;
  const ephemeralStorage = Boolean(process.env.VERCEL) && !mongoConnected;
  const envFallbackConfigured = hasEnvFallbackCookies();
  if (!active) {
    return {
      configured: false,
      source: 'none' as const,
      storageBackend: (mongoConnected ? 'mongodb' : 'none') as StorageBackend,
      mongoConfigured,
      mongoConnected,
      mongoError: mongoConfigured && !mongoConnected ? lastMongoError : null,
      mode: null,
      authUser: '',
      fingerprint: null,
      updatedAt: null,
      lastRefreshedAt: null,
      ephemeralStorage,
      runtime: 'node' as const,
      envFallbackConfigured,
    };
  }
  return {
    configured: true,
    source: active.source,
    storageBackend: active.storageBackend,
    mongoConfigured,
    mongoConnected,
    mongoError: mongoConfigured && !mongoConnected ? lastMongoError : null,
    mode: active.mode,
    authUser: active.authUser,
    fingerprint: active.fingerprint,
    updatedAt: active.updatedAt,
    lastRefreshedAt: active.lastRefreshedAt,
    ephemeralStorage,
    runtime: 'node' as const,
    envFallbackConfigured,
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
  forceTimestampUpdate = false,
): Promise<void> {
  if ((!rotated && !forceTimestampUpdate) || active.source !== 'admin_store') return;
  const persistPromise = saveEncryptedCookies({
    mode: active.mode,
    cookie_header:
      active.mode === 'header' ? rotated?.cookieHeader || active.cookieHeader : undefined,
    secure_1psid: rotated?.psid || active.psid,
    secure_1psidts: rotated?.psidts || active.psidts,
    auth_user: active.authUser,
    updated_at: active.updatedAt || undefined,
    last_refreshed_at: new Date().toISOString(),
  }).catch(() => {});
  if (forceTimestampUpdate) {
    await persistPromise;
  } else {
    void persistPromise;
  }
}

async function getAvailableModelsCached() {
  const active = await getActiveCookies();
  let baseModels: PublicModelInfo[] = [];
  let liveDiscovered = false;
  let accountSlot = active?.authUser || '';

  if (!active) {
    baseModels = buildPublicModelList([]);
  } else if (
    cachedModelsEntry &&
    cachedModelsEntry.fingerprint === active.fingerprint &&
    Date.now() - cachedModelsEntry.fetchedAt < MODEL_CACHE_TTL_MS
  ) {
    baseModels = cachedModelsEntry.models;
    liveDiscovered = true;
  } else {
    try {
      const discovered = await discoverGeminiAccountModels(toCookieInput(active));
      await persistRotatedIfNeeded(active, discovered.rotatedCookies);
      cachedModelsEntry = {
        fingerprint: active.fingerprint,
        fetchedAt: Date.now(),
        models: discovered.models,
      };
      baseModels = discovered.models;
      liveDiscovered = true;
      accountSlot = discovered.authUser || accountSlot;
    } catch {
      baseModels = buildPublicModelList([]);
      liveDiscovered = false;
    }
  }

  const usageSnap = await getUsageSnapshot(baseModels.map((m) => m.id));
  const enrichedModels = baseModels.map((m) => ({
    ...m,
    usage: usageSnap.models[m.id] || undefined,
  }));

  return {
    models: enrichedModels,
    liveDiscovered,
    accountSlot,
    defaultModel: enrichedModels[0]?.id || 'gemini-2.5-flash',
    thinkingModes: THINKING_MODES_CATALOG,
    usage: usageSnap,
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

  const googKeyHeader = req.headers['x-goog-api-key'];
  const googKey = (Array.isArray(googKeyHeader) ? googKeyHeader[0] : googKeyHeader || '').trim();
  if (googKey && verifyPassword(googKey)) {
    next();
    return;
  }

  const queryKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
  if (queryKey && verifyPassword(queryKey)) {
    next();
    return;
  }

  if (verifySessionToken(extractAdminToken(req))) {
    next();
    return;
  }

  res.status(401).json({
    detail:
      'Unauthorized. Send Authorization: Bearer <APP_PASSWORD>, X-API-Key, x-goog-api-key, ?key=, or sign in.',
  });
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function detectMimeFromBuffer(buf: Buffer, fallback = 'image/jpeg'): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  const norm = (fallback || 'image/jpeg').split(';')[0].trim().toLowerCase();
  const mapped = norm === 'image/jpg' ? 'image/jpeg' : norm;
  return ALLOWED_MIME_TYPES.has(mapped) ? mapped : 'image/jpeg';
}

function decodeBase64ToBuffer(rawB64: string, index: number): Buffer {
  const cleaned = (rawB64 || '').replace(/\s+/g, '');
  if (!cleaned) {
    throw new GeminiWebError(`Empty base64 image payload at index ${index}.`, 400, 'INVALID_IMAGE');
  }
  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.byteLength === 0) {
    throw new GeminiWebError(`Invalid base64 image payload at index ${index}.`, 400, 'INVALID_IMAGE');
  }
  if (buffer.byteLength > MAX_SINGLE_FILE_BYTES) {
    throw new GeminiWebError(
      `Image #${index} exceeds ${MAX_SINGLE_FILE_LIMIT_LABEL} limit.`,
      413,
      'PAYLOAD_TOO_LARGE',
    );
  }
  return buffer;
}

async function resolveImageUrlToInput(
  urlStr: string,
  index: number,
  tempDir: string,
): Promise<UploadedImageInput> {
  const trimmed = (urlStr || '').trim();
  if (trimmed.startsWith('data:')) {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(trimmed);
    if (!match) {
      throw new GeminiWebError(`Invalid data URL image at index ${index}.`, 400, 'INVALID_IMAGE');
    }
    const buffer = decodeBase64ToBuffer(match[2], index);
    const mime = detectMimeFromBuffer(buffer, match[1]);
    if (!ALLOWED_MIME_TYPES.has(mime)) {
      throw new GeminiWebError(
        `Unsupported image MIME type (${mime}). Allowed: JPEG, PNG, WEBP.`,
        400,
        'UNSUPPORTED_IMAGE',
      );
    }
    const filename = `openai_img_${index}${MIME_TO_EXT[mime]}`;
    await fs.writeFile(path.join(tempDir, filename), buffer);
    return { filename, mimeType: mime, buffer };
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const resp = await fetch(trimmed, { signal: AbortSignal.timeout(20_000) });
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
      throw new GeminiWebError(
        `Remote image #${index} exceeds ${MAX_SINGLE_FILE_LIMIT_LABEL} limit.`,
        413,
        'PAYLOAD_TOO_LARGE',
      );
    }
    const filename = `openai_img_${index}${MIME_TO_EXT[mime]}`;
    await fs.writeFile(path.join(tempDir, filename), buffer);
    return { filename, mimeType: mime, buffer };
  }

  const buffer = decodeBase64ToBuffer(trimmed, index);
  const mime = detectMimeFromBuffer(buffer, 'image/jpeg');
  const filename = `openai_img_${index}${MIME_TO_EXT[mime]}`;
  await fs.writeFile(path.join(tempDir, filename), buffer);
  return { filename, mimeType: mime, buffer };
}

async function stageBase64ImageToInput(
  base64Data: string,
  rawMimeType: string,
  index: number,
  tempDir: string,
): Promise<UploadedImageInput> {
  const trimmed = (base64Data || '').trim();
  const dataMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(trimmed);
  const buffer = decodeBase64ToBuffer(dataMatch ? dataMatch[2] : trimmed, index);
  const mime = detectMimeFromBuffer(buffer, dataMatch ? dataMatch[1] : rawMimeType || 'image/jpeg');
  if (!ALLOWED_MIME_TYPES.has(mime)) {
    throw new GeminiWebError(
      `Unsupported image MIME type (${mime}). Allowed: JPEG, PNG, WEBP.`,
      400,
      'UNSUPPORTED_IMAGE',
    );
  }
  const filename = `inline_img_${index}${MIME_TO_EXT[mime]}`;
  await fs.writeFile(path.join(tempDir, filename), buffer);
  return { filename, mimeType: mime, buffer };
}

async function stageFlexibleImageItem(
  item: unknown,
  index: number,
  tempDir: string,
): Promise<UploadedImageInput> {
  if (typeof item === 'string') {
    return resolveImageUrlToInput(item, index, tempDir);
  }
  if (item && typeof item === 'object') {
    const rec = item as Record<string, unknown>;
    const rawMime = String(rec.mime_type || rec.mimeType || rec.media_type || 'image/jpeg');
    let dataVal = rec.data ?? rec.base64 ?? rec.url ?? rec.image_url;
    if (dataVal && typeof dataVal === 'object') {
      const nested = dataVal as Record<string, unknown>;
      dataVal = nested.url ?? nested.data;
    }
    if (typeof dataVal === 'string' && dataVal.trim()) {
      const s = dataVal.trim();
      if (s.startsWith('data:') || /^https?:\/\//i.test(s)) {
        return resolveImageUrlToInput(s, index, tempDir);
      }
      return stageBase64ImageToInput(s, rawMime, index, tempDir);
    }
  }
  throw new GeminiWebError(
    `Invalid image entry at index ${index}. Expected base64 string, data: URI, or {data, mime_type}.`,
    400,
    'INVALID_IMAGE',
  );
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
  'api/identity_check.py',
  'api/identity_routes.py',
  'frontend/index.html',
  'frontend/style.css',
  'frontend/app.js',
  'requirements.txt',
  'vercel.json',
  'railway.json',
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
      'Authorization, X-API-Key, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, X-Admin-Token, Content-Type',
    );
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Retry-After, X-RateLimit-Limit-Requests, X-RateLimit-Remaining-Requests, X-RateLimit-Reset-Requests, X-RateLimit-Limit-Tokens, X-RateLimit-Remaining-Tokens, X-RateLimit-Reset-Tokens, X-RateLimit-Model, X-RateLimit-Model-Limit-Day, X-RateLimit-Model-Remaining-Day, X-RateLimit-Model-Limit-RPM, X-RateLimit-Model-Remaining-RPM',
    );
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };

  app.use('/api', corsMiddleware);
  app.use('/v1', corsMiddleware);
  app.use('/v1beta', corsMiddleware);
  app.use('/claude', corsMiddleware);
  app.use('/gemini', corsMiddleware);
  app.use(express.json({ limit: IS_VERCEL ? '10mb' : '30mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      maxUploadBytes: MAX_TOTAL_BYTES,
      maxSingleFileBytes: MAX_SINGLE_FILE_BYTES,
    });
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
    if (!verifyPassword(password) && !verifyPassword(password.trim())) {
      res.status(401).json({ detail: 'Invalid APP_PASSWORD.' });
      return;
    }
    const token = createSessionToken();
    const isHttps = isHttpsRequest(req);
    const cookieOpts = {
      httpOnly: true,
      sameSite: isHttps ? ('none' as const) : ('lax' as const),
      secure: isHttps,
      ...(isHttps ? { partitioned: true } : {}),
      maxAge: SESSION_TTL_SECONDS * 1000,
      path: '/',
    } as express.CookieOptions;
    res.cookie(SESSION_COOKIE_NAME, token, cookieOpts);
    res.json({ ok: true, adminToken: token });
  });

  app.post('/api/logout', (req, res) => {
    const isHttps = isHttpsRequest(req);
    const clearOpts = {
      httpOnly: true,
      sameSite: isHttps ? ('none' as const) : ('lax' as const),
      secure: isHttps,
      ...(isHttps ? { partitioned: true } : {}),
      path: '/',
    } as express.CookieOptions;
    res.clearCookie(SESSION_COOKIE_NAME, clearOpts);
    res.json({ ok: true });
  });

  app.get('/api/usage', async (_req, res) => {
    res.json(await getUsageSnapshot());
  });

  app.get('/api/admin/usage', requireAdminAuth, async (_req, res) => {
    res.json(await getUsageSnapshot());
  });

  app.post('/api/admin/usage/config', requireAdminAuth, async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    res.json(await updateUsageConfig(body));
  });

  app.post('/api/admin/usage/reset', requireAdminAuth, async (_req, res) => {
    res.json(await resetUsageCounters());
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
    let rawHeader = typeof req.body?.cookie_header === 'string' ? req.body.cookie_header.trim() : '';
    let rawPsid = cleanSingleCookieValue(
      typeof req.body?.secure_1psid === 'string' ? req.body.secure_1psid : '',
      '__Secure-1PSID',
    );
    const rawPsidts = cleanSingleCookieValue(
      typeof req.body?.secure_1psidts === 'string' ? req.body.secure_1psidts : '',
      '__Secure-1PSIDTS',
    );
    const rawAuthUser = typeof req.body?.auth_user === 'string' ? req.body.auth_user.trim() : '';

    if (
      !rawHeader &&
      (rawPsid.includes(';') ||
        rawPsid.includes('\t') ||
        rawPsid.startsWith('[') ||
        rawPsid.startsWith('{'))
    ) {
      rawHeader = rawPsid;
      rawPsid = '';
    }

    const requestedMode: CookieMode =
      req.body?.mode === 'header' || Boolean(rawHeader) ? 'header' : 'pair';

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
          detail:
            'The Cookie header is missing __Secure-1PSID. Copy the full Cookie header from an authenticated gemini.google.com request.',
        });
        return;
      }
    } else if (!psid) {
      res.status(400).json({ detail: '__Secure-1PSID is required.' });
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
      const finalAuthUser = validation.authUser || authUser;
      const finalHeader =
        requestedMode === 'header'
          ? validation.rotatedCookies?.cookieHeader || rawHeader
          : undefined;

      await saveEncryptedCookies({
        mode: requestedMode,
        cookie_header: finalHeader,
        secure_1psid: finalPsid,
        secure_1psidts: finalPsidts,
        auth_user: finalAuthUser,
      });

      cachedModelsEntry = {
        fingerprint: computeFingerprint(finalPsid, finalAuthUser),
        fetchedAt: Date.now(),
        models: validation.models,
      };
      void prewarmGeminiSession({
        cookieHeader: finalHeader,
        psid: finalPsid,
        psidts: finalPsidts,
        authUser: finalAuthUser,
      }).catch(() => {});

      const statusPayload = await getCookieStatus();
      res.json({
        ...statusPayload,
        availableModels: validation.models,
      });
    } catch (err) {
      if (err instanceof GeminiWebError) {
        const mappedStatus =
          err.statusCode === 401 || err.statusCode === 403 ? 422 : err.statusCode;
        res.status(mappedStatus).json({
          detail: err.message,
          code: mappedStatus === 422 ? 'GOOGLE_COOKIES_INVALID' : err.code,
        });
        return;
      }
      res.status(502).json({
        detail: `Cookie validation failed: ${(err as Error).message || 'Unable to verify session.'}`,
      });
    }
  });

  app.post('/api/admin/cookies/refresh', requireAdminAuth, async (_req, res) => {
    const active = await getActiveCookies();
    if (!active) {
      res.status(400).json({ detail: 'No Google session cookies configured to refresh.' });
      return;
    }

    try {
      const rotation = await rotateGoogleSessionCookies(toCookieInput(active));
      await persistRotatedIfNeeded(active, rotation.rotatedCookies, true);
      cachedModelsEntry = null;
      const statusPayload = await getCookieStatus();
      res.json({
        ...statusPayload,
        rotated: Boolean(rotation.rotatedCookies),
      });
    } catch (err) {
      cachedModelsEntry = null;
      if (err instanceof GeminiWebError) {
        const mappedStatus =
          err.statusCode === 401 || err.statusCode === 403 ? 422 : err.statusCode;
        res.status(mappedStatus).json({
          detail: err.message,
          code: mappedStatus === 422 ? 'GOOGLE_COOKIES_INVALID' : err.code,
        });
        return;
      }
      res.status(502).json({
        detail: `Session refresh failed: ${(err as Error).message || 'Unable to rotate Google cookies.'}`,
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

  const rawBinaryMiddleware = express.raw({
    type: ['image/*', 'application/octet-stream'],
    limit: IS_VERCEL ? '5mb' : '21mb',
  });

  const multipartGenerateMiddleware = (req: Request, res: Response, next: NextFunction) => {
    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    if (ctype.includes('multipart/form-data')) {
      upload.fields([
        { name: 'files', maxCount: 20 },
        { name: 'images', maxCount: 20 },
      ])(req, res, next);
      return;
    }
    if (ctype.startsWith('image/') || ctype.includes('application/octet-stream')) {
      rawBinaryMiddleware(req, res, next);
      return;
    }
    next();
  };

  const handleGenerateEndpoint =
    (fastMode: boolean) => async (req: Request, res: Response) => {
      const startedAt = Date.now();
      const ctype = String(req.headers['content-type'] || '').toLowerCase();
      const isRawBinary =
        Buffer.isBuffer(req.body) &&
        (ctype.startsWith('image/') || ctype.includes('application/octet-stream'));

      const defaultPrompt = fastMode
        ? 'Extract all visible text and structured fields into clean JSON.'
        : '';
      const rawPrompt = (
        typeof req.body?.prompt === 'string'
          ? req.body.prompt
          : typeof req.query.prompt === 'string'
            ? req.query.prompt
            : typeof req.headers['x-prompt'] === 'string'
              ? req.headers['x-prompt']
              : defaultPrompt
      ).trim();

      if (!rawPrompt) {
        res.status(400).json({ detail: 'Field "prompt" is required and cannot be empty.' });
        return;
      }

      const filesMap = (req.files || {}) as Record<string, Express.Multer.File[]>;
      const uploadedFiles = [...(filesMap.files || []), ...(filesMap.images || [])];

      const defaultModel = fastMode ? 'gemini-auto' : 'gemini-3.6-flash';
      const requestedModel = (
        typeof req.body?.model === 'string' && req.body.model.trim()
          ? req.body.model
          : typeof req.query.model === 'string' && req.query.model.trim()
            ? req.query.model
            : typeof req.headers['x-model'] === 'string' && req.headers['x-model'].trim()
              ? req.headers['x-model']
              : defaultModel
      ).trim();

      const rawThinkingMode =
        req.body?.thinking_mode ??
        req.body?.thinkingMode ??
        req.query.thinking_mode ??
        req.headers['x-thinking-mode'];

      const rawThinking =
        req.body?.thinking ?? req.query.thinking ?? req.headers['x-thinking'];
      const extendedThinking =
        rawThinking !== undefined
          ? rawThinking === true ||
            String(rawThinking).toLowerCase() === 'true' ||
            String(rawThinking) === '1'
          : false;

      const resolvedThinkingMode: ThinkingMode = normalizeThinkingMode(
        rawThinkingMode !== undefined
          ? String(rawThinkingMode)
          : fastMode && !extendedThinking
            ? 'off'
            : undefined,
        extendedThinking,
      );

      const rawJsonMode =
        req.body?.json_mode ?? req.query.json_mode ?? req.headers['x-json-mode'];
      const jsonMode =
        rawJsonMode !== undefined
          ? rawJsonMode === true ||
            String(rawJsonMode).toLowerCase() === 'true' ||
            String(rawJsonMode) === '1'
          : false;

      const rawTemporary = !isRawBinary
        ? req.body?.temporary ?? req.query.temporary ?? req.headers['x-temporary']
        : req.query.temporary ?? req.headers['x-temporary'];
      const temporary =
        rawTemporary !== undefined && rawTemporary !== ''
          ? rawTemporary === true ||
            String(rawTemporary).toLowerCase() === 'true' ||
            String(rawTemporary) === '1'
          : undefined;

      const jsonSchema = !isRawBinary ? req.body?.json_schema : undefined;

      const activeCookies = await getActiveCookies();

      if (!activeCookies) {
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
        let totalBytes = 0;

        if (isRawBinary) {
          const rawBuf = req.body as Buffer;
          if (!rawBuf.byteLength) {
            res.status(400).json({ detail: 'Raw binary image body cannot be empty.' });
            return;
          }
          if (rawBuf.byteLength > MAX_SINGLE_FILE_BYTES) {
            res.status(413).json({
              detail: `Image payload exceeds ${MAX_SINGLE_FILE_LIMIT_LABEL} limit.`,
            });
            return;
          }
          const mime = detectMimeFromBuffer(rawBuf, ctype);
          if (!ALLOWED_MIME_TYPES.has(mime)) {
            res.status(400).json({
              detail: `Unsupported image type (${mime || 'unknown'}). Allowed: JPEG, PNG, WEBP.`,
            });
            return;
          }
          totalBytes += rawBuf.byteLength;
          stagedImages.push({
            filename: `raw_img_1${MIME_TO_EXT[mime]}`,
            mimeType: mime,
            buffer: rawBuf,
          });
        }

        for (let i = 0; i < uploadedFiles.length; i += 1) {
          const file = uploadedFiles[i];
          const mime = detectMimeFromBuffer(file.buffer, (file.mimetype || '').toLowerCase());
          if (!ALLOWED_MIME_TYPES.has(mime)) {
            res.status(400).json({
              detail: `Unsupported image type (${mime || 'unknown'}). Allowed: JPEG, PNG, WEBP.`,
            });
            return;
          }
          totalBytes += file.size;
          if (totalBytes > MAX_TOTAL_BYTES) {
            res.status(413).json({
              detail: `Total upload payload exceeds ${MAX_TOTAL_LIMIT_LABEL} limit.`,
            });
            return;
          }
          const ext = MIME_TO_EXT[mime];
          const filename = `img_${i + 1}${ext}`;
          stagedImages.push({
            filename,
            mimeType: mime,
            buffer: file.buffer,
          });
        }

        if (!isRawBinary) {
          const rawInlineCandidates = [
            req.body?.images,
            req.body?.files,
            req.body?.images_base64,
            req.body?.files_base64,
          ];
          const inlineItems: unknown[] = [];
          for (const candidate of rawInlineCandidates) {
            if (Array.isArray(candidate)) {
              inlineItems.push(...candidate);
            } else if (
              (typeof candidate === 'string' && candidate.trim()) ||
              (candidate && typeof candidate === 'object')
            ) {
              inlineItems.push(candidate);
            }
          }

          for (let i = 0; i < inlineItems.length; i += 1) {
            const item = inlineItems[i];
            if (typeof item === 'string' && !item.trim()) continue;
            const staged = await stageFlexibleImageItem(item, stagedImages.length + 1, tempDir);
            totalBytes += staged.buffer.byteLength;
            if (totalBytes > MAX_TOTAL_BYTES) {
              res.status(413).json({
                detail: `Total upload payload exceeds ${MAX_TOTAL_LIMIT_LABEL} limit.`,
              });
              return;
            }
            stagedImages.push(staged);
          }
        }

        const estPromptTokens = estimateTokens(rawPrompt);
        const rateCheck = await checkAndReserveUsage(requestedModel, estPromptTokens);
        applyHeadersToRes(res, rateCheck.headers);
        if (!rateCheck.allowed && rateCheck.errorInfo) {
          res.status(429).json({
            detail: rateCheck.errorInfo.message,
            code: 'RATE_LIMIT_EXCEEDED',
            scope: rateCheck.errorInfo.scope,
            retry_after: rateCheck.errorInfo.retryAfter,
          });
          return;
        }

        const webResult = await generateWithGeminiCookies({
          credentials: toCookieInput(activeCookies),
          prompt: rawPrompt,
          files: stagedImages,
          requestedModel,
          extendedThinking,
          thinkingMode: resolvedThinkingMode,
          jsonMode,
          jsonSchema,
          temporary,
          fastMode,
          maxRetries: 3,
        });
        await persistRotatedIfNeeded(activeCookies, webResult.rotatedCookies);

        const postHeaders = await recordCompletedUsage(
          webResult.model,
          estPromptTokens,
          estimateTokens(webResult.text),
          webResult.thoughts ? estimateTokens(webResult.thoughts) : 0,
        );
        applyHeadersToRes(res, postHeaders);

        res.json({
          success: true,
          mode: fastMode ? 'fast_binary' : 'standard',
          model: webResult.model,
          thinking_mode: webResult.thinkingMode,
          thinking_enabled: webResult.thinkingEnabled,
          temporary: webResult.temporary,
          thoughts: webResult.thoughts,
          images_processed: stagedImages.length,
          payload_bytes: totalBytes,
          duration_ms: Math.max(1, Date.now() - startedAt),
          text: webResult.text,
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
        if (errorObj.status === 429 || readableMsg.includes('429') || readableMsg.includes('RESOURCE_EXHAUSTED')) {
          res.status(429).json({ detail: 'Rate limit reached (429). Please retry shortly.' });
          return;
        }
        res.status(500).json({ detail: readableMsg });
      } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    };

  app.post(
    '/api/generate',
    requireApiOrAdminAuth,
    multipartGenerateMiddleware,
    handleGenerateEndpoint(false),
  );

  app.post(
    '/api/generate/fast',
    requireApiOrAdminAuth,
    multipartGenerateMiddleware,
    handleGenerateEndpoint(true),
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
      thinking_mode?: string;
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
          error: {
            message: `Total image payload exceeds ${MAX_TOTAL_LIMIT_LABEL} limit.`,
            type: 'invalid_request_error',
          },
        });
        return;
      }

      const requestedModel = (body.model || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
      const jsonMode =
        body.response_format?.type === 'json_object' ||
        body.response_format?.type === 'json_schema';
      const jsonSchema = body.response_format?.json_schema?.schema;
      const resolvedThinkingMode = normalizeThinkingMode(
        body.thinking_mode || body.reasoning_effort,
        requestedModel.toLowerCase().includes('thinking'),
      );
      const extendedThinking =
        resolvedThinkingMode !== 'off' && resolvedThinkingMode !== 'auto'
          ? true
          : requestedModel.toLowerCase().includes('thinking');

      const promptTokens = estimateTokens(fullPrompt);
      const rateCheck = await checkAndReserveUsage(requestedModel, promptTokens);
      applyHeadersToRes(res, rateCheck.headers);
      if (!rateCheck.allowed && rateCheck.errorInfo) {
        res.status(429).json({
          error: {
            message: rateCheck.errorInfo.message,
            type: 'rate_limit_exceeded',
            code: 'rate_limit_exceeded',
          },
        });
        return;
      }

      const result = await generateWithGeminiCookies({
        credentials: toCookieInput(activeCookies),
        prompt: fullPrompt,
        files: stagedImages,
        requestedModel,
        extendedThinking,
        thinkingMode: resolvedThinkingMode,
        jsonMode,
        jsonSchema,
        maxRetries: 3,
      });

      await persistRotatedIfNeeded(activeCookies, result.rotatedCookies);

      const completionId = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);
      const reasoningTokens = result.thoughts ? estimateTokens(result.thoughts) : 0;
      const rawCompletionTokens = estimateTokens(result.text);
      const completionTokens = rawCompletionTokens + reasoningTokens;

      const postHeaders = await recordCompletedUsage(
        result.model,
        promptTokens,
        rawCompletionTokens,
        reasoningTokens,
      );
      applyHeadersToRes(res, postHeaders);

      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const deltaObj: Record<string, unknown> = {
          role: 'assistant',
          content: result.text,
        };
        if (result.thoughts) {
          deltaObj.reasoning_content = result.thoughts;
        }
        const firstChunk = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model: result.model,
          choices: [{ index: 0, delta: deltaObj, finish_reason: null }],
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

      const messageObj: Record<string, unknown> = {
        role: 'assistant',
        content: result.text,
      };
      if (result.thoughts) {
        messageObj.reasoning_content = result.thoughts;
      }

      res.json({
        id: completionId,
        object: 'chat.completion',
        created,
        model: result.model,
        choices: [
          {
            index: 0,
            message: messageObj,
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

  // Anthropic Claude compatible endpoints (/claude/v1/models, /v1/messages/count_tokens, /v1/messages)
  const extractClaudePromptAndImages = async (
    body: {
      system?: string | Array<{ type?: string; text?: string }>;
      messages?: Array<{
        role?: string;
        content?:
          | string
          | Array<{
              type?: string;
              text?: string;
              source?: { type?: string; media_type?: string; data?: string; url?: string };
              content?: string | Array<{ type?: string; text?: string }>;
            }>;
      }>;
    },
    tempDir?: string,
  ): Promise<{ fullPrompt: string; stagedImages: UploadedImageInput[] }> => {
    const segments: string[] = [];
    const stagedImages: UploadedImageInput[] = [];
    let imgCounter = 0;

    if (typeof body.system === 'string' && body.system.trim()) {
      segments.push(`SYSTEM: ${body.system.trim()}`);
    } else if (Array.isArray(body.system)) {
      const sysText = body.system
        .filter((b) => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
        .map((b) => b.text!.trim())
        .join('\n');
      if (sysText) segments.push(`SYSTEM: ${sysText}`);
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    for (const msg of messages) {
      const role = (msg.role || 'user').toUpperCase();
      if (typeof msg.content === 'string') {
        if (msg.content.trim()) {
          segments.push(
            messages.length === 1 && !body.system && role === 'USER'
              ? msg.content.trim()
              : `${role}: ${msg.content.trim()}`,
          );
        }
        continue;
      }
      if (Array.isArray(msg.content)) {
        const textBits: string[] = [];
        for (const block of msg.content) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            textBits.push(block.text.trim());
          } else if (block?.type === 'image' && block.source && tempDir) {
            imgCounter += 1;
            if (block.source.type === 'base64' && block.source.data) {
              stagedImages.push(
                await stageBase64ImageToInput(
                  block.source.data,
                  block.source.media_type || 'image/jpeg',
                  imgCounter,
                  tempDir,
                ),
              );
            } else if (block.source.type === 'url' && block.source.url) {
              stagedImages.push(await resolveImageUrlToInput(block.source.url, imgCounter, tempDir));
            }
          } else if (block?.type === 'tool_result') {
            if (typeof block.content === 'string' && block.content.trim()) {
              textBits.push(block.content.trim());
            } else if (Array.isArray(block.content)) {
              for (const sub of block.content) {
                if (sub?.type === 'text' && sub.text?.trim()) textBits.push(sub.text.trim());
              }
            }
          }
        }
        if (textBits.length > 0) {
          const joined = textBits.join('\n');
          segments.push(
            messages.length === 1 && !body.system && role === 'USER' ? joined : `${role}: ${joined}`,
          );
        }
      }
    }

    return { fullPrompt: segments.join('\n\n').trim(), stagedImages };
  };

  app.get('/claude/v1/models', requireApiOrAdminAuth, async (_req, res) => {
    const { models } = await getAvailableModelsCached();
    const createdAt = new Date().toISOString();
    res.json({
      data: models.map((m) => ({
        id: m.id,
        display_name: m.displayName,
        created_at: createdAt,
        type: 'model',
      })),
      has_more: false,
      first_id: models[0]?.id || 'gemini-2.5-flash',
      last_id: models[models.length - 1]?.id || 'gemini-2.5-flash',
    });
  });

  app.post('/v1/messages/count_tokens', requireApiOrAdminAuth, async (req, res) => {
    const body = (req.body || {}) as Parameters<typeof extractClaudePromptAndImages>[0];
    const { fullPrompt } = await extractClaudePromptAndImages(body);
    res.json({ input_tokens: estimateTokens(fullPrompt) });
  });

  const resolveClaudeThinkingMode = (
    body: {
      thinking?: { type?: string; budget_tokens?: number };
      thinking_mode?: string;
      thinkingMode?: string;
    },
    requestedModel: string,
  ): ThinkingMode => {
    const explicit = body.thinking_mode || body.thinkingMode;
    if (explicit) {
      return normalizeThinkingMode(explicit, requestedModel.toLowerCase().includes('thinking'));
    }
    const tType = (body.thinking?.type || '').trim().toLowerCase();
    if (tType === 'disabled' || tType === 'off' || tType === 'none') {
      return 'off';
    }
    if (tType === 'enabled' || tType === 'adaptive') {
      const budget = body.thinking?.budget_tokens;
      if (typeof budget === 'number') {
        if (budget <= 0) return 'off';
        if (budget <= 1024) return 'minimal';
        if (budget <= 4096) return 'low';
        if (budget <= 16384) return 'medium';
        return 'high';
      }
      return 'high';
    }
    return requestedModel.toLowerCase().includes('thinking') ? 'high' : 'auto';
  };

  app.post('/v1/messages', requireApiOrAdminAuth, async (req, res) => {
    const body = (req.body || {}) as Parameters<typeof extractClaudePromptAndImages>[0] & {
      model?: string;
      max_tokens?: number;
      stream?: boolean;
      thinking?: { type?: string; budget_tokens?: number };
      thinking_mode?: string;
      thinkingMode?: string;
    };

    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (messages.length === 0) {
      res.status(400).json({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Field "messages" must be a non-empty array.' },
      });
      return;
    }

    const activeCookies = await getActiveCookies();
    if (!activeCookies) {
      res.status(503).json({
        type: 'error',
        error: {
          type: 'api_error',
          message: 'No Google session cookies configured in Cookie Admin.',
        },
      });
      return;
    }

    const tempDir = path.join(os.tmpdir(), `gemini_gw_claude_${crypto.randomUUID()}`);
    try {
      await fs.mkdir(tempDir, { recursive: true });
      const { fullPrompt, stagedImages } = await extractClaudePromptAndImages(body, tempDir);

      if (!fullPrompt) {
        res.status(400).json({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'Messages contain no text prompt.' },
        });
        return;
      }

      const totalBytes = stagedImages.reduce((s, img) => s + img.buffer.byteLength, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        res.status(413).json({
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: `Total image payload exceeds ${MAX_TOTAL_LIMIT_LABEL} limit.`,
          },
        });
        return;
      }

      const requestedModel = (body.model || 'gemini-2.5-flash').trim() || 'gemini-2.5-flash';
      const resolvedThinkingMode = resolveClaudeThinkingMode(body, requestedModel);
      const extendedThinking =
        resolvedThinkingMode !== 'off' && resolvedThinkingMode !== 'auto'
          ? true
          : requestedModel.toLowerCase().includes('thinking');

      const inputTokens = estimateTokens(fullPrompt);
      const rateCheck = await checkAndReserveUsage(requestedModel, inputTokens);
      applyHeadersToRes(res, rateCheck.headers);
      if (!rateCheck.allowed && rateCheck.errorInfo) {
        res.status(429).json({
          type: 'error',
          error: {
            type: 'rate_limit_error',
            message: rateCheck.errorInfo.message,
          },
        });
        return;
      }

      const result = await generateWithGeminiCookies({
        credentials: toCookieInput(activeCookies),
        prompt: fullPrompt,
        files: stagedImages,
        requestedModel,
        extendedThinking,
        thinkingMode: resolvedThinkingMode,
        maxRetries: 3,
      });

      await persistRotatedIfNeeded(activeCookies, result.rotatedCookies);

      const messageId = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const rawOutputTokens = estimateTokens(result.text);
      const reasoningTokens = result.thoughts ? estimateTokens(result.thoughts) : 0;
      const outputTokens = rawOutputTokens + reasoningTokens;

      const postHeaders = await recordCompletedUsage(
        result.model,
        inputTokens,
        rawOutputTokens,
        reasoningTokens,
      );
      applyHeadersToRes(res, postHeaders);

      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const writeEvent = (event: string, data: unknown) => {
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        writeEvent('message_start', {
          type: 'message_start',
          message: {
            id: messageId,
            type: 'message',
            role: 'assistant',
            model: result.model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: inputTokens, output_tokens: 0 },
          },
        });
        let blockIdx = 0;
        if (result.thoughts) {
          writeEvent('content_block_start', {
            type: 'content_block_start',
            index: blockIdx,
            content_block: { type: 'thinking', thinking: '' },
          });
          writeEvent('content_block_delta', {
            type: 'content_block_delta',
            index: blockIdx,
            delta: { type: 'thinking_delta', thinking: result.thoughts },
          });
          writeEvent('content_block_stop', {
            type: 'content_block_stop',
            index: blockIdx,
          });
          blockIdx += 1;
        }
        writeEvent('content_block_start', {
          type: 'content_block_start',
          index: blockIdx,
          content_block: { type: 'text', text: '' },
        });
        writeEvent('content_block_delta', {
          type: 'content_block_delta',
          index: blockIdx,
          delta: { type: 'text_delta', text: result.text },
        });
        writeEvent('content_block_stop', {
          type: 'content_block_stop',
          index: blockIdx,
        });
        writeEvent('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: outputTokens },
        });
        writeEvent('message_stop', { type: 'message_stop' });
        res.end();
        return;
      }

      const contentBlocks: Array<Record<string, unknown>> = [];
      if (result.thoughts) {
        contentBlocks.push({ type: 'thinking', thinking: result.thoughts });
      }
      contentBlocks.push({ type: 'text', text: result.text });

      res.json({
        id: messageId,
        type: 'message',
        role: 'assistant',
        model: result.model,
        content: contentBlocks,
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
        },
      });
    } catch (err) {
      const status = err instanceof GeminiWebError ? err.statusCode : 500;
      const msg = (err as Error).message || 'Claude message completion failed.';
      res.status(status).json({
        type: 'error',
        error: {
          type: err instanceof GeminiWebError ? err.code : 'api_error',
          message: msg,
        },
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // Google Gemini Native compatible endpoints (/v1beta/models, :generateContent, :streamGenerateContent)
  const handleGeminiListModels = async (_req: Request, res: Response) => {
    const { models } = await getAvailableModelsCached();
    res.json({
      models: models.map((m) => ({
        name: `models/${m.id}`,
        version: '1.0',
        displayName: m.displayName,
        description: m.description,
        inputTokenLimit: 1_000_000,
        outputTokenLimit: 65_536,
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
      })),
    });
  };

  const handleGeminiGetModel = async (req: Request, res: Response) => {
    const rawId = String(req.params.modelId || '').replace(/^models\//, '');
    const { models } = await getAvailableModelsCached();
    const match = models.find((m) => m.id === rawId);
    if (!match) {
      res.status(404).json({
        error: { code: 404, message: `Model models/${rawId} not found.`, status: 'NOT_FOUND' },
      });
      return;
    }
    res.json({
      name: `models/${match.id}`,
      version: '1.0',
      displayName: match.displayName,
      description: match.description,
      inputTokenLimit: 1_000_000,
      outputTokenLimit: 65_536,
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
    });
  };

  const resolveGeminiThinkingMode = (
    genConfig: {
      thinkingConfig?: {
        thinkingBudget?: number;
        thinking_budget?: number;
        thinkingLevel?: string;
        thinking_level?: string;
        thinkingMode?: string;
      };
      thinking_config?: {
        thinkingBudget?: number;
        thinking_budget?: number;
        thinkingLevel?: string;
        thinking_level?: string;
        thinkingMode?: string;
      };
    },
    requestedModel: string,
  ): ThinkingMode => {
    const tCfg = genConfig.thinkingConfig || genConfig.thinking_config;
    if (tCfg && typeof tCfg === 'object') {
      const level = (tCfg.thinkingLevel || tCfg.thinking_level || tCfg.thinkingMode || '').trim();
      if (level) {
        return normalizeThinkingMode(level, requestedModel.toLowerCase().includes('thinking'));
      }
      const budget = tCfg.thinkingBudget ?? tCfg.thinking_budget;
      if (typeof budget === 'number') {
        if (budget <= 0) return 'off';
        if (budget <= 1024) return 'minimal';
        if (budget <= 4096) return 'low';
        if (budget <= 16384) return 'medium';
        return 'high';
      }
      return 'high';
    }
    return requestedModel.toLowerCase().includes('thinking') ? 'high' : 'auto';
  };

  const handleGeminiGenerateAction = async (req: Request, res: Response) => {
    const modelAction = String(req.params.modelAction || '');
    const colonIdx = modelAction.lastIndexOf(':');
    if (colonIdx <= 0) {
      res.status(400).json({
        error: {
          code: 400,
          message: 'Invalid Gemini endpoint. Use /v1beta/models/{model}:generateContent or :streamGenerateContent.',
          status: 'INVALID_ARGUMENT',
        },
      });
      return;
    }

    const requestedModel = modelAction.slice(0, colonIdx).trim() || 'gemini-2.5-flash';
    const action = modelAction.slice(colonIdx + 1).trim();
    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
      res.status(404).json({
        error: { code: 404, message: `Unsupported action :${action}.`, status: 'NOT_FOUND' },
      });
      return;
    }

    const activeCookies = await getActiveCookies();
    if (!activeCookies) {
      res.status(503).json({
        error: {
          code: 503,
          message: 'No Google session cookies configured in Cookie Admin.',
          status: 'UNAVAILABLE',
        },
      });
      return;
    }

    const body = (req.body || {}) as {
      systemInstruction?: { parts?: Array<{ text?: string }> };
      system_instruction?: { parts?: Array<{ text?: string }> };
      contents?: Array<{
        role?: string;
        parts?: Array<{
          text?: string;
          inlineData?: { mimeType?: string; data?: string };
          inline_data?: { mime_type?: string; data?: string };
          fileData?: { fileUri?: string };
          file_data?: { file_uri?: string };
        }>;
      }>;
      generationConfig?: {
        responseMimeType?: string;
        response_mime_type?: string;
        responseSchema?: unknown;
        response_schema?: unknown;
        thinkingConfig?: {
          thinkingBudget?: number;
          thinking_budget?: number;
          thinkingLevel?: string;
          thinking_level?: string;
          thinkingMode?: string;
        };
        thinking_config?: {
          thinkingBudget?: number;
          thinking_budget?: number;
          thinkingLevel?: string;
          thinking_level?: string;
          thinkingMode?: string;
        };
      };
    };

    const contents = Array.isArray(body.contents) ? body.contents : [];
    if (contents.length === 0) {
      res.status(400).json({
        error: {
          code: 400,
          message: 'Field "contents" must be a non-empty array.',
          status: 'INVALID_ARGUMENT',
        },
      });
      return;
    }

    const tempDir = path.join(os.tmpdir(), `gemini_gw_native_${crypto.randomUUID()}`);
    try {
      await fs.mkdir(tempDir, { recursive: true });
      const promptSegments: string[] = [];
      const stagedImages: UploadedImageInput[] = [];
      let imgCounter = 0;

      const sysInst = body.systemInstruction || body.system_instruction;
      if (sysInst?.parts?.length) {
        const sysText = sysInst.parts
          .map((p) => p?.text?.trim() || '')
          .filter(Boolean)
          .join('\n');
        if (sysText) promptSegments.push(`SYSTEM: ${sysText}`);
      }

      for (const content of contents) {
        const role = (content.role || 'user').toUpperCase();
        const textBits: string[] = [];
        for (const part of content.parts || []) {
          if (typeof part?.text === 'string' && part.text.trim()) {
            textBits.push(part.text.trim());
          }
          const inline = part?.inlineData || (part?.inline_data ? { mimeType: part.inline_data.mime_type, data: part.inline_data.data } : undefined);
          if (inline?.data) {
            imgCounter += 1;
            stagedImages.push(
              await stageBase64ImageToInput(
                inline.data,
                inline.mimeType || 'image/jpeg',
                imgCounter,
                tempDir,
              ),
            );
          }
          const fileUri = part?.fileData?.fileUri || part?.file_data?.file_uri;
          if (fileUri && /^https?:\/\//i.test(fileUri)) {
            imgCounter += 1;
            stagedImages.push(await resolveImageUrlToInput(fileUri, imgCounter, tempDir));
          }
        }
        if (textBits.length > 0) {
          const joined = textBits.join('\n');
          promptSegments.push(
            contents.length === 1 && !sysInst && role === 'USER' ? joined : `${role}: ${joined}`,
          );
        }
      }

      const fullPrompt = promptSegments.join('\n\n').trim();
      if (!fullPrompt) {
        res.status(400).json({
          error: {
            code: 400,
            message: 'Contents contain no text prompt.',
            status: 'INVALID_ARGUMENT',
          },
        });
        return;
      }

      const totalBytes = stagedImages.reduce((s, img) => s + img.buffer.byteLength, 0);
      if (totalBytes > MAX_TOTAL_BYTES) {
        res.status(413).json({
          error: {
            code: 413,
            message: `Total image payload exceeds ${MAX_TOTAL_LIMIT_LABEL} limit.`,
            status: 'INVALID_ARGUMENT',
          },
        });
        return;
      }

      const genConfig = body.generationConfig || {};
      const responseMime = (genConfig.responseMimeType || genConfig.response_mime_type || '').toLowerCase();
      const jsonMode = responseMime === 'application/json';
      const jsonSchema = genConfig.responseSchema ?? genConfig.response_schema;
      const resolvedThinkingMode = resolveGeminiThinkingMode(genConfig, requestedModel);
      const extendedThinking =
        resolvedThinkingMode !== 'off' && resolvedThinkingMode !== 'auto'
          ? true
          : requestedModel.toLowerCase().includes('thinking');

      const promptTokens = estimateTokens(fullPrompt);
      const rateCheck = await checkAndReserveUsage(requestedModel, promptTokens);
      applyHeadersToRes(res, rateCheck.headers);
      if (!rateCheck.allowed && rateCheck.errorInfo) {
        res.status(429).json({
          error: {
            code: 429,
            message: rateCheck.errorInfo.message,
            status: 'RESOURCE_EXHAUSTED',
          },
        });
        return;
      }

      const result = await generateWithGeminiCookies({
        credentials: toCookieInput(activeCookies),
        prompt: fullPrompt,
        files: stagedImages,
        requestedModel,
        extendedThinking,
        thinkingMode: resolvedThinkingMode,
        jsonMode,
        jsonSchema,
        maxRetries: 3,
      });

      await persistRotatedIfNeeded(activeCookies, result.rotatedCookies);

      const thoughtTokens = result.thoughts ? estimateTokens(result.thoughts) : 0;
      const outputTokens = estimateTokens(result.text);

      const postHeaders = await recordCompletedUsage(
        result.model,
        promptTokens,
        outputTokens,
        thoughtTokens,
      );
      applyHeadersToRes(res, postHeaders);

      const partsList: Array<Record<string, unknown>> = [];
      if (result.thoughts) {
        partsList.push({ text: result.thoughts, thought: true });
      }
      partsList.push({ text: result.text });

      const usageMetadata: Record<string, number> = {
        promptTokenCount: promptTokens,
        candidatesTokenCount: outputTokens,
        totalTokenCount: promptTokens + outputTokens + thoughtTokens,
      };
      if (thoughtTokens) {
        usageMetadata.thoughtsTokenCount = thoughtTokens;
      }

      const responsePayload = {
        candidates: [
          {
            content: {
              role: 'model',
              parts: partsList,
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
        usageMetadata,
        modelVersion: result.model,
      };

      if (action === 'streamGenerateContent') {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.write(`data: ${JSON.stringify(responsePayload)}\n\n`);
        res.end();
        return;
      }

      res.json(responsePayload);
    } catch (err) {
      const status = err instanceof GeminiWebError ? err.statusCode : 500;
      const msg = (err as Error).message || 'Gemini generateContent failed.';
      res.status(status).json({
        error: {
          code: status,
          message: msg,
          status: err instanceof GeminiWebError ? err.code : 'INTERNAL',
        },
      });
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  };

  app.get('/v1beta/models', requireApiOrAdminAuth, handleGeminiListModels);
  app.get('/gemini/v1beta/models', requireApiOrAdminAuth, handleGeminiListModels);
  app.get('/v1beta/models/:modelId', requireApiOrAdminAuth, handleGeminiGetModel);
  app.post('/v1beta/models/:modelAction', requireApiOrAdminAuth, handleGeminiGenerateAction);
  app.post('/gemini/v1beta/models/:modelAction', requireApiOrAdminAuth, handleGeminiGenerateAction);

  app.use((err: Error & { code?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (err?.code === 'LIMIT_FILE_SIZE') {
      res.status(413).json({
        detail: `An uploaded image exceeds the ${MAX_SINGLE_FILE_LIMIT_LABEL} single-file limit.`,
      });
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

  // Passive session health check only on a 24h interval when explicitly enabled (ntthanh2603 pattern),
  // never hammering accounts.google.com/RotateCookies every 8 minutes (which triggers Google session revocations).
  if (cleanEnvValue(process.env.GEMINI_AUTO_REFRESH).toLowerCase() === 'true') {
    let keepAliveInFlight = false;
    const refreshHours = Math.max(1, Number(process.env.GEMINI_REFRESH_INTERVAL_HOURS) || 24);
    const keepAliveInterval = setInterval(async () => {
      if (keepAliveInFlight) return;
      keepAliveInFlight = true;
      try {
        const active = await getActiveCookies();
        if (!active || active.source !== 'admin_store') return;
        const rotation = await rotateGoogleSessionCookies(toCookieInput(active));
        await persistRotatedIfNeeded(active, rotation.rotatedCookies, true);
      } catch {
        // Background check failure is non-fatal
      } finally {
        keepAliveInFlight = false;
      }
    }, refreshHours * 60 * 60 * 1000);
    keepAliveInterval.unref();
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Gemini Gateway server running on http://0.0.0.0:${PORT}`);
    void getActiveCookies()
      .then((active) => (active ? prewarmGeminiSession(toCookieInput(active)) : undefined))
      .catch(() => {});
  });
}

createServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
