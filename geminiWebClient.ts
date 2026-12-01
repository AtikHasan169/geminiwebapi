import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const DEFAULT_LANGUAGE = 'en';
const DEFAULT_PUSH_ID = 'feeds/mcudyrk2a4khkz';
const DEFAULT_METADATA = ['', '', '', null, null, null, null, null, null, ''];
const MODEL_HEADER_KEY = 'x-goog-ext-525001261-jspb';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MAX_HEADER_SIZE = 256 * 1024; // Google Gemini sends large CSP frame-ancestors headers (>16KB)
const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 32,
  maxFreeSockets: 16,
});

export class GeminiWebError extends Error {
  statusCode: number;
  code: string;

  constructor(message: string, statusCode = 500, code = 'GEMINI_WEB_ERROR') {
    super(message);
    this.name = 'GeminiWebError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CookieCredentialsInput {
  cookieHeader?: string;
  psid?: string;
  psidts?: string;
  authUser?: string;
}

export interface UploadedImageInput {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

export type ThinkingMode = 'off' | 'auto' | 'minimal' | 'low' | 'medium' | 'high';

export interface ThinkingModeMetadata {
  id: ThinkingMode;
  label: string;
  description: string;
  upstreamFlag: number;
}

export const THINKING_MODES_CATALOG: ThinkingModeMetadata[] = [
  {
    id: 'off',
    label: 'Off (Direct Fast)',
    description: 'Low/off reasoning effort (upstream wire level 1) for lowest latency.',
    upstreamFlag: 1,
  },
  {
    id: 'auto',
    label: 'Auto (Model Native)',
    description: 'Uses each model’s native Gemini Web reasoning mode (level 2 for Thinking/Pro, level 1 for Flash).',
    upstreamFlag: 2,
  },
  {
    id: 'minimal',
    label: 'Minimal (Quick Check)',
    description: 'Uses fast reasoning effort (upstream wire level 1) with concise verification.',
    upstreamFlag: 1,
  },
  {
    id: 'low',
    label: 'Low (Fast Thinking)',
    description: 'Maps to ntthanh2603 low effort (upstream wire level 1).',
    upstreamFlag: 1,
  },
  {
    id: 'medium',
    label: 'Medium (Standard Thinking)',
    description: 'Maps to ntthanh2603 medium effort (upstream wire level 4).',
    upstreamFlag: 4,
  },
  {
    id: 'high',
    label: 'High (Deep Think)',
    description: 'Maps to ntthanh2603 high effort (upstream wire level 2) with full thought summary extraction.',
    upstreamFlag: 2,
  },
];

export interface PublicModelInfo {
  id: string;
  displayName: string;
  category: 'pro' | 'flash' | 'thinking' | 'research' | 'other';
  supportsThinking: boolean;
  thinkingModes: ThinkingMode[];
  defaultThinkingMode: ThinkingMode;
  upstreamModelId: string;
  modelNumber: number;
  liveDiscovered: boolean;
  supportsVision: boolean;
  protocols: Array<'multipart' | 'openai' | 'claude' | 'gemini'>;
  isAvailable: boolean;
  isAlias: boolean;
  description: string;
}

export interface DiscoveredModel {
  modelId: string;
  modelName: string;
  displayName: string;
  description: string;
  capacity: number;
  capacityField: number;
  modelNumber: number;
  isAvailable: boolean;
  aliases: string[];
  liveDiscovered?: boolean;
}

interface GeminiSessionContext {
  cookies: Map<string, string>;
  accessToken: string;
  buildLabel: string | null;
  sessionId: string | null;
  language: string;
  pushId: string;
  pctx: string;
  authUser: string;
  clientSessionId: string;
  reqId: number;
}

const GEMINI_UPLOAD_AUTH = 'Basic c2F2ZXM6cyNMdGhlNmxzd2F2b0RsN3J1d1U=';
const UPLOAD_ENDPOINT_PRIMARY = 'https://content-push.googleapis.com/upload';
const DEFAULT_ERROR_REPLIES = [
  'I seem to be encountering an error. Can I try something else for you?',
  'I encountered an error doing what you asked. Could you try again?',
  "I'm having a hard time fulfilling your request. Can I help you with something else instead?",
  'Something went wrong. Please try again.',
  'Sorry, something went wrong. Please try your request again.',
  'Something went wrong.',
];

function isTemporaryChatEnabled(): boolean {
  const raw = String(process.env.GEMINI_TEMPORARY ?? 'true').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function getFirstResponseTimeoutMs(extendedThinking: boolean): number {
  const raw = process.env.GEMINI_FIRST_RESPONSE_TIMEOUT_SECONDS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed * 1000);
    }
  }
  return extendedThinking ? 35_000 : 20_000;
}

function getStreamIdleTimeoutMs(): number {
  const raw = process.env.GEMINI_STREAM_IDLE_TIMEOUT_SECONDS;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed * 1000);
    }
  }
  return 15_000;
}

interface HttpResponseData {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export function cleanSingleCookieValue(rawVal?: string | null, cookieName = ''): string {
  let val = (rawVal || '').trim();
  if (cookieName && val.toLowerCase().startsWith(`${cookieName.toLowerCase()}=`)) {
    val = val.slice(cookieName.length + 1).trim();
  }
  if (val.endsWith(';')) {
    val = val.slice(0, -1).trim();
  }
  if (val.length >= 2 && val[0] === val[val.length - 1] && (val[0] === '"' || val[0] === "'")) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function parseCookieHeaderString(rawHeader: string): Map<string, string> {
  const jar = new Map<string, string>();
  const text = (rawHeader || '').trim();
  if (!text) return jar;

  // 1. JSON array (Cookie-Editor / EditThisCookie) or JSON object
  if ((text.startsWith('[') && text.endsWith(']')) || (text.startsWith('{') && text.endsWith('}'))) {
    try {
      const parsedJson = JSON.parse(text) as unknown;
      if (Array.isArray(parsedJson)) {
        for (const item of parsedJson) {
          if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const name = String(rec.name || rec.key || '').trim();
            const val = String(rec.value || '').trim();
            if (name && val) jar.set(name, val);
          }
        }
        if (jar.size > 0) return jar;
      } else if (parsedJson && typeof parsedJson === 'object') {
        for (const [k, v] of Object.entries(parsedJson as Record<string, unknown>)) {
          if ((typeof v === 'string' || typeof v === 'number') && k.trim() && String(v).trim()) {
            jar.set(k.trim(), String(v).trim());
          }
        }
        if (jar.size > 0) return jar;
      }
    } catch {
      // Fall through to text parsers
    }
  }

  // 2. Chrome DevTools Application -> Cookies tab-separated rows or Netscape cookie file
  if (text.includes('\t')) {
    for (const line of text.split(/\r?\n/)) {
      const trimmedLine = line.trim();
      if (!trimmedLine || trimmedLine.startsWith('#')) continue;
      const cols = trimmedLine.split('\t').map((c) => c.trim());
      if (cols.length >= 7 && (cols[0].toLowerCase().includes('google') || cols[0].startsWith('.'))) {
        if (cols[5] && cols[6]) {
          jar.set(cols[5], cols[6]);
          continue;
        }
      }
      if (cols.length >= 2 && !cols[0].includes('=')) {
        const [name, val] = cols;
        if (name && val && !name.toLowerCase().startsWith('name')) {
          jar.set(name, val);
        }
      }
    }
    if (jar.size > 0) return jar;
  }

  // 3. Standard Cookie header string (single or multi-line)
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^cookie\s*:\s*/i, '').trim();
    if (!line) continue;
    for (const segment of line.split(';')) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = trimmed.slice(0, eqIdx).trim();
      const value = cleanSingleCookieValue(trimmed.slice(eqIdx + 1));
      if (name && value) {
        jar.set(name, value);
      }
    }
  }
  return jar;
}

export function sanitizeAuthUser(authUser?: string | null): string {
  const trimmed = (authUser || '').trim();
  if (!trimmed) return '';
  const match = /\/u\/(\d+)/.exec(trimmed);
  if (match?.[1]) return match[1];
  return /^\d+$/.test(trimmed) ? trimmed : '';
}

function getAccountPathPrefix(authUser: string): string {
  return authUser ? `/u/${authUser}` : '';
}

function buildGeminiUrl(pathSuffix: string, authUser: string): string {
  const prefix = getAccountPathPrefix(authUser);
  return `https://gemini.google.com${prefix}${pathSuffix}`;
}

function formatCookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function mergeSetCookies(jar: Map<string, string>, setCookieHeader: string | string[] | undefined): void {
  if (!setCookieHeader) return;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const raw of list) {
    const semiIdx = raw.indexOf(';');
    const pair = (semiIdx === -1 ? raw : raw.slice(0, semiIdx)).trim();
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (name && value && value !== 'EXPIRED') {
      jar.set(name, value);
    }
  }
}

function buildCookieJarFromInput(input: CookieCredentialsInput): Map<string, string> {
  const jar = input.cookieHeader ? parseCookieHeaderString(input.cookieHeader) : new Map<string, string>();
  const cleanPsid = cleanSingleCookieValue(input.psid, '__Secure-1PSID');
  const cleanPsidts = cleanSingleCookieValue(input.psidts, '__Secure-1PSIDTS');
  if (cleanPsid) jar.set('__Secure-1PSID', cleanPsid);
  if (cleanPsidts) jar.set('__Secure-1PSIDTS', cleanPsidts);
  if (!jar.has('CONSENT')) jar.set('CONSENT', 'YES+');
  return jar;
}

const SESSION_CACHE_TTL_MS = 20 * 60 * 1000;
const RAW_MODELS_CACHE_TTL_MS = 15 * 60 * 1000;

const sessionCache = new Map<
  string,
  { ctx: GeminiSessionContext; fetchedAt: number }
>();

const rawModelsCache = new Map<
  string,
  { models: DiscoveredModel[]; fetchedAt: number }
>();

function getCredentialsKey(creds: CookieCredentialsInput): string {
  const jar = buildCookieJarFromInput(creds);
  const psid = jar.get('__Secure-1PSID') || '';
  const psidts = jar.get('__Secure-1PSIDTS') || '';
  const authUser = sanitizeAuthUser(creds.authUser);
  return `${authUser}:${psid.slice(-16)}:${psidts.slice(-16)}`;
}

function httpsRequestRaw(
  rawUrl: string,
  options: {
    method: 'GET' | 'POST' | 'OPTIONS';
    headers?: Record<string, string>;
    body?: string | Buffer;
    jar: Map<string, string>;
    timeoutMs?: number;
    maxRedirects?: number;
  },
): Promise<HttpResponseData> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxRedirects = options.maxRedirects ?? 6;

  const execOnce = (targetUrl: string, redirectsLeft: number): Promise<HttpResponseData> =>
    new Promise((resolve, reject) => {
      const parsed = new URL(targetUrl);
      const headers: Record<string, string> = {
        'User-Agent': USER_AGENT,
        Accept: '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        Connection: 'keep-alive',
        ...(options.headers || {}),
      };
      const cookieStr = formatCookieHeader(options.jar);
      if (cookieStr) {
        headers.Cookie = cookieStr;
      }
      if (options.body !== undefined && !headers['Content-Length']) {
        const len = Buffer.isBuffer(options.body)
          ? options.body.byteLength
          : Buffer.byteLength(options.body, 'utf8');
        headers['Content-Length'] = String(len);
      }

      const req = https.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: `${parsed.pathname}${parsed.search}`,
          method: options.method,
          headers,
          agent: parsed.protocol === 'https:' ? KEEP_ALIVE_HTTPS_AGENT : undefined,
          maxHeaderSize: MAX_HEADER_SIZE,
          timeout: timeoutMs,
        },
        (res) => {
          mergeSetCookies(options.jar, res.headers['set-cookie']);

          const statusCode = res.statusCode ?? 0;
          const location = res.headers.location;
          if (location && [301, 302, 303, 307, 308].includes(statusCode) && redirectsLeft > 0) {
            res.resume();
            const nextUrl = new URL(location, parsed).toString();
            execOnce(nextUrl, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', reject);
        },
      );

      req.on('timeout', () => {
        req.destroy(new GeminiWebError('Upstream request to Gemini timed out.', 504, 'TIMEOUT'));
      });
      req.on('error', (err) => reject(err));

      if (options.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });

  return execOnce(rawUrl, maxRedirects);
}

function parseStreamingFrames(rawText: string): unknown[] {
  let buf = rawText;
  if (buf.startsWith(")]}'")) {
    buf = buf.slice(4).trimStart();
  }

  const frames: unknown[] = [];
  let pos = 0;
  const len = buf.length;

  while (pos < len) {
    while (pos < len && /\s/.test(buf[pos])) {
      pos += 1;
    }
    if (pos >= len) break;

    const rest = buf.slice(pos);
    const match = /^(\d+)\n/.exec(rest);
    if (!match) break;

    const unitLen = Number(match[1]);
    const payloadStart = pos + match[0].length;
    if (!Number.isFinite(unitLen) || unitLen <= 0 || payloadStart + unitLen > len) {
      break;
    }

    // JavaScript strings use UTF-16 code units, matching Google's frame length markers.
    const chunk = buf.slice(payloadStart, payloadStart + unitLen).trim();
    pos = payloadStart + unitLen;
    if (!chunk) continue;

    try {
      const parsed = JSON.parse(chunk);
      if (Array.isArray(parsed)) {
        frames.push(...parsed);
      } else {
        frames.push(parsed);
      }
    } catch {
      // Ignore incomplete/malformed chunk
    }
  }

  if (frames.length > 0) return frames;

  const trimmed = buf.trim();
  if (!trimmed) return [];
  try {
    const whole = JSON.parse(trimmed);
    return Array.isArray(whole) ? whole : [whole];
  } catch {
    const collected: unknown[] = [];
    for (const line of trimmed.split('\n')) {
      const l = line.trim();
      if (!l) continue;
      try {
        const parsed = JSON.parse(l);
        if (Array.isArray(parsed)) collected.push(...parsed);
        else if (parsed && typeof parsed === 'object') collected.push(parsed);
      } catch {
        // Ignore non-JSON lines
      }
    }
    return collected;
  }
}

function extractRegexGroup(text: string, pattern: RegExp): string | null {
  const m = pattern.exec(text);
  return m?.[1] ? m[1] : null;
}

function computeCapacity(tierFlags: unknown[], capabilityFlags: unknown[]): [number, number] {
  if (tierFlags.includes(21)) return [1, 13];
  if (tierFlags.includes(22)) return [2, 13];
  if (capabilityFlags.includes(115)) return [4, 12];
  if (tierFlags.includes(16) || capabilityFlags.includes(106)) return [3, 12];
  if (tierFlags.includes(8) || capabilityFlags.includes(19)) return [2, 12];
  return [1, 12];
}

function buildModelHeader(
  model: DiscoveredModel,
  clientSessionId: string,
  extendedThinking: boolean,
  thinkWireOverride?: number,
): Record<string, string> {
  const thinkWire =
    typeof thinkWireOverride === 'number' ? thinkWireOverride : extendedThinking ? 2 : 1;
  const capField = model.capacityField === 13 ? 13 : 12;
  const capVal = model.capacity || 1;
  const offset = capField - 12;
  const headerArr: unknown[] = new Array(17 + offset).fill(null);
  headerArr[0] = 1;
  headerArr[4] = model.modelId;
  headerArr[7] = 0;
  headerArr[8] = [4, 5, 6, 8];
  // CapacityField is a one-based protocol field number (12 or 13).
  headerArr[capField - 1] = capVal;
  headerArr[14 + offset] = model.modelNumber;
  headerArr[15 + offset] = thinkWire;
  headerArr[16 + offset] = clientSessionId || crypto.randomUUID().toUpperCase();
  return {
    [MODEL_HEADER_KEY]: JSON.stringify(headerArr),
    'x-goog-ext-73010989-jspb': '[0]',
    'x-goog-ext-73010990-jspb': '[0,0,0]',
  };
}

function parseModelsFromBatchExec(rawText: string): {
  statusCode: number | null;
  models: DiscoveredModel[];
} {
  const frames = parseStreamingFrames(rawText);
  for (const part of frames) {
    if (!Array.isArray(part) || part.length < 3) continue;
    if (part[1] !== 'otAQ7b') continue;
    const bodyStr = part[2];
    if (typeof bodyStr !== 'string') continue;

    let body: unknown;
    try {
      body = JSON.parse(bodyStr);
    } catch {
      continue;
    }
    if (!Array.isArray(body)) continue;

    const statusCode = typeof body[14] === 'number' ? body[14] : null;
    const modelsRaw = Array.isArray(body[15]) ? body[15] : [];
    const tierFlags = Array.isArray(body[16]) ? body[16] : [];
    const capabilityFlags = Array.isArray(body[17]) ? body[17] : [];
    const [capacity, capacityField] = computeCapacity(tierFlags, capabilityFlags);
    const unauth = statusCode === 1016;

    const models: DiscoveredModel[] = [];
    const usedPrimaryNames = new Set<string>();

    for (const item of modelsRaw) {
      if (!Array.isArray(item) || typeof item[0] !== 'string' || !item[0]) continue;
      const modelId = item[0];
      const categoryName = String(item[1] || item[10] || '').trim();
      const displayName = String(item[11] || item[19] || item[1] || '').trim();
      const description = String(item[12] || item[2] || '').trim();
      const modelNumber =
        typeof item[17] === 'number'
          ? item[17]
          : typeof item[9] === 'number'
            ? item[9]
            : 1;

      const aliases = new Set<string>([modelId.toLowerCase()]);
      const verMatch = /\b(\d+(?:\.\d+)?)\b/.exec(`${displayName} ${categoryName}`);
      const verStr = verMatch?.[1] || null;
      const dSlug = displayName
        ? displayName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '')
        : '';
      const cSlug = categoryName
        ? categoryName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '')
        : '';

      if (displayName) {
        aliases.add(displayName.toLowerCase());
        aliases.add(dSlug);
        aliases.add(dSlug.startsWith('gemini-') ? dSlug : `gemini-${dSlug}`);
      }
      if (categoryName) {
        aliases.add(categoryName.toLowerCase());
        aliases.add(cSlug);
        aliases.add(cSlug.startsWith('gemini-') ? cSlug : `gemini-${cSlug}`);
        if (verStr && !cSlug.includes(verStr)) {
          aliases.add(`gemini-${verStr}-${cSlug}`);
        }
      }

      let primaryName = `gemini-${modelId.toLowerCase()}`;
      if (dSlug && verStr) {
        primaryName = dSlug.startsWith('gemini-') ? dSlug : `gemini-${dSlug}`;
      } else if (verStr && cSlug) {
        primaryName = `gemini-${verStr}-${cSlug}`;
      } else if (dSlug && cSlug && dSlug !== cSlug && !dSlug.includes(cSlug)) {
        primaryName = `gemini-${dSlug}-${cSlug}`;
      } else if (dSlug) {
        primaryName = dSlug.startsWith('gemini-') ? dSlug : `gemini-${dSlug}`;
      } else if (cSlug) {
        primaryName = cSlug.startsWith('gemini-') ? cSlug : `gemini-${cSlug}`;
      }

      if (usedPrimaryNames.has(primaryName)) {
        if (cSlug && !primaryName.includes(cSlug)) {
          primaryName = `${primaryName}-${cSlug}`;
        }
        if (usedPrimaryNames.has(primaryName)) {
          primaryName = `${primaryName}-${modelId.slice(0, 6).toLowerCase()}`;
        }
      }
      usedPrimaryNames.add(primaryName);
      aliases.add(primaryName);

      models.push({
        modelId,
        modelName: primaryName,
        displayName: displayName || categoryName || modelId,
        description,
        capacity,
        capacityField,
        modelNumber,
        isAvailable: !unauth,
        aliases: Array.from(aliases),
        liveDiscovered: true,
      });
    }

    return { statusCode, models };
  }
  return { statusCode: null, models: [] };
}

export function classifyModelCategory(name: string): PublicModelInfo['category'] {
  const lower = name.toLowerCase();
  if (lower.includes('research') || lower.includes('carbon') || lower.includes('argon')) return 'research';
  if (lower.includes('thinking') || lower.includes('reasoning')) return 'thinking';
  if (lower.includes('flash') || lower.includes('hydrogen') || lower.includes('lite')) return 'flash';
  if (lower.includes('pro') || lower.includes('neon') || lower.includes('advanced') || lower.includes('ultra')) return 'pro';
  return 'other';
}

const ALL_PROTOCOLS: Array<'multipart' | 'openai' | 'claude' | 'gemini'> = [
  'multipart',
  'openai',
  'claude',
  'gemini',
];

const ALL_THINKING_MODES: ThinkingMode[] = ['off', 'auto', 'minimal', 'low', 'medium', 'high'];

/**
 * Static fallback catalog used when cookies are not yet configured or otAQ7b returns empty.
 * When live models are discovered from otAQ7b (ntthanh2603 protocol), live account models always take precedence.
 */
export const REAL_GEMINI_WEB_MODELS: DiscoveredModel[] = [
  {
    modelId: 'fbb127bbb056c959',
    modelName: 'gemini-3.6-flash',
    displayName: 'Gemini 3.6 Flash',
    description:
      'Fallback Flash model profile (live otAQ7b account models take priority when cookies are connected).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: [
      'fbb127bbb056c959',
      'gemini-3.6-flash',
      '3.6-flash',
      'gemini-2.5-flash',
      '2.5-flash',
      'flash',
      'gemini-flash',
    ],
    liveDiscovered: false,
  },
  {
    modelId: 'fbb127bbb056c959',
    modelName: 'gemini-auto',
    displayName: 'Gemini Auto',
    description:
      'Adaptive Gemini Web router (fast direct mode by default; uses account Auto model when available via otAQ7b).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: ['gemini-auto', 'auto', 'default'],
    liveDiscovered: false,
  },
  {
    modelId: 'cf41b0e0dd7d53e5',
    modelName: 'gemini-3.5-flash-lite',
    displayName: 'Gemini 3.5 Flash-Lite',
    description:
      'Ultra-fast ~1s lightweight multimodal & captcha OCR model on Gemini Web (zexadev Nov 2026 upstream ID cf41b0e0dd7d53e5, mode #6).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 6,
    isAvailable: true,
    aliases: [
      'cf41b0e0dd7d53e5',
      'gemini-3.5-flash-lite',
      '3.5-flash-lite',
      'flash-lite',
      'gemini-flash-lite',
      'lite',
    ],
    liveDiscovered: false,
  },
  {
    modelId: '56fdd199312815e2',
    modelName: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen (3.8 Flash)',
    description:
      'High-speed signed-in multimodal & reasoning model on Gemini Web (zexadev Nov 2026 upstream ID 56fdd199312815e2, mode #1).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: [
      '56fdd199312815e2',
      'gemini-4-hydrogen',
      '4-hydrogen',
      'hydrogen',
      'gemini-3.8-flash',
      '3.8-flash',
      'gemini-3.7-flash',
      '3.7-flash',
      'gemini-3.0-flash',
      '3.0-flash',
      'gemini-3-flash',
      'gemini-2.5-flash-thinking',
      '2.5-flash-thinking',
      'thinking',
      'gemini-thinking',
    ],
    liveDiscovered: false,
  },
  {
    modelId: 'e6fa609c3fa255c0',
    modelName: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon (3.1 Pro)',
    description:
      'Deeper multi-step analysis, coding, and reasoning model replacing 3.1 Pro (zexadev Nov 2026 upstream ID e6fa609c3fa255c0, mode #3).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 3,
    isAvailable: true,
    aliases: [
      'e6fa609c3fa255c0',
      'gemini-4-neon',
      '4-neon',
      'neon',
      'gemini-3.1-pro',
      '3.1-pro',
      'gemini-2.5-pro',
      '2.5-pro',
      'pro',
      'gemini-pro',
      'gemini-3.0-flash-thinking',
      '3.0-flash-thinking',
      'gemini-3-thinking',
    ],
    liveDiscovered: false,
  },
  {
    modelId: '95a4c0abcba24364',
    modelName: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon (4 Argon)',
    description:
      'Flagship complex reasoning, deep research, and architecture model (zexadev Nov 2026 upstream ID 95a4c0abcba24364, mode #8).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 8,
    isAvailable: true,
    aliases: [
      '95a4c0abcba24364',
      'gemini-4-carbon',
      '4-carbon',
      'carbon',
      'gemini-4-argon',
      '4-argon',
      'argon',
      'gemini-3.0-pro',
      '3.0-pro',
      'gemini-3-pro',
      'gemini-deep-research',
      'deep-research',
    ],
    liveDiscovered: false,
  },
  {
    modelId: 'fbb127bbb056c959',
    modelName: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash (→ 3.6 Flash)',
    description: 'Compatible alias routed to live Gemini 3.6 Flash (upstream ID fbb127bbb056c959, mode #1).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: ['gemini-2.5-flash', '2.5-flash'],
    liveDiscovered: false,
  },
  {
    modelId: '56fdd199312815e2',
    modelName: 'gemini-3.0-flash',
    displayName: 'Gemini 3.0 Flash (→ 4 Hydrogen)',
    description:
      'Compatible alias routed to live Gemini 4 Hydrogen / 3.8 Flash (upstream ID 56fdd199312815e2, mode #1).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: ['gemini-3.0-flash', '3.0-flash', 'gemini-3-flash'],
    liveDiscovered: false,
  },
  {
    modelId: 'e6fa609c3fa255c0',
    modelName: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro (→ 4 Neon)',
    description:
      'Compatible alias routed to live Gemini 4 Neon / 3.1 Pro (upstream ID e6fa609c3fa255c0, mode #3).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 3,
    isAvailable: true,
    aliases: ['gemini-2.5-pro', '2.5-pro'],
    liveDiscovered: false,
  },
  {
    modelId: '95a4c0abcba24364',
    modelName: 'gemini-3.0-pro',
    displayName: 'Gemini 3.0 Pro (→ 4 Carbon)',
    description:
      'Compatible alias routed to live Gemini 4 Carbon / 4 Argon (upstream ID 95a4c0abcba24364, mode #8).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 8,
    isAvailable: true,
    aliases: ['gemini-3.0-pro', '3.0-pro', 'gemini-3-pro'],
    liveDiscovered: false,
  },
];

export function normalizeThinkingMode(
  rawMode?: string | boolean | null,
  fallbackBoolean?: boolean,
): ThinkingMode {
  if (typeof rawMode === 'boolean') {
    return rawMode ? 'high' : 'off';
  }
  const cleaned = String(rawMode ?? '').trim().toLowerCase();
  if (cleaned === 'off' || cleaned === 'none' || cleaned === 'false' || cleaned === '0' || cleaned === 'disabled') {
    return 'off';
  }
  if (cleaned === 'minimal' || cleaned === 'min') {
    return 'minimal';
  }
  if (cleaned === 'low' || cleaned === 'fast' || cleaned === 'light') {
    return 'low';
  }
  if (cleaned === 'medium' || cleaned === 'med' || cleaned === 'standard' || cleaned === 'balanced') {
    return 'medium';
  }
  if (
    cleaned === 'high' ||
    cleaned === 'deep' ||
    cleaned === 'extended' ||
    cleaned === 'max' ||
    cleaned === 'true' ||
    cleaned === '1' ||
    cleaned === 'enabled'
  ) {
    return 'high';
  }
  if (cleaned === 'auto' || cleaned === 'adaptive' || cleaned === 'default') {
    return 'auto';
  }
  if (fallbackBoolean !== undefined) {
    return fallbackBoolean ? 'high' : 'off';
  }
  return 'auto';
}

function getDefaultThinkingModeForCategory(category: PublicModelInfo['category']): ThinkingMode {
  if (category === 'thinking' || category === 'pro' || category === 'research') {
    return 'high';
  }
  return 'off';
}

export function buildPublicModelList(discovered: DiscoveredModel[]): PublicModelInfo[] {
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const list: PublicModelInfo[] = [];

  for (const m of discovered) {
    const key = m.modelName.toLowerCase();
    const idKey = m.modelId.toLowerCase();
    if (seenNames.has(key) || seenIds.has(idKey)) continue;
    seenNames.add(key);
    seenIds.add(idKey);
    const category = classifyModelCategory(`${m.modelName} ${m.displayName} ${m.description}`);
    list.push({
      id: m.modelName,
      displayName: m.displayName || m.modelName,
      category,
      supportsThinking: true,
      thinkingModes: ALL_THINKING_MODES,
      defaultThinkingMode: getDefaultThinkingModeForCategory(category),
      upstreamModelId: m.modelId,
      modelNumber: m.modelNumber,
      liveDiscovered: true,
      supportsVision: true,
      protocols: ALL_PROTOCOLS,
      isAvailable: m.isAvailable,
      isAlias: false,
      description:
        m.description ||
        `Live Google account model (upstream ID ${m.modelId}, mode #${m.modelNumber}).`,
    });
  }

  if (list.length > 0) {
    if (!seenNames.has('gemini-auto')) {
      const primary = list[0];
      list.push({
        id: 'gemini-auto',
        displayName: 'Gemini Auto (Fast Router)',
        category: 'other',
        supportsThinking: true,
        thinkingModes: ALL_THINKING_MODES,
        defaultThinkingMode: 'off',
        upstreamModelId: primary.upstreamModelId,
        modelNumber: primary.modelNumber,
        liveDiscovered: primary.liveDiscovered,
        supportsVision: true,
        protocols: ALL_PROTOCOLS,
        isAvailable: primary.isAvailable,
        isAlias: true,
        description: `Routes automatically via ${primary.displayName} (fast direct mode unless deeper thinking is requested).`,
      });
    }
    return list;
  }

  for (const catalogModel of REAL_GEMINI_WEB_MODELS) {
    const key = catalogModel.modelName.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    seenIds.add(catalogModel.modelId.toLowerCase());
    const category = classifyModelCategory(
      `${catalogModel.modelName} ${catalogModel.displayName} ${catalogModel.description}`,
    );
    list.push({
      id: catalogModel.modelName,
      displayName: catalogModel.displayName,
      category,
      supportsThinking: true,
      thinkingModes: ALL_THINKING_MODES,
      defaultThinkingMode: getDefaultThinkingModeForCategory(category),
      upstreamModelId: catalogModel.modelId,
      modelNumber: catalogModel.modelNumber,
      liveDiscovered: false,
      supportsVision: true,
      protocols: ALL_PROTOCOLS,
      isAvailable: true,
      isAlias: catalogModel.displayName.includes('→'),
      description: catalogModel.description,
    });
  }

  return list;
}

function mergeCandidatePool(liveModels: DiscoveredModel[]): DiscoveredModel[] {
  // ntthanh2603 protocol: prefer live otAQ7b account models whenever discovered,
  // and only use static fallback models when live discovery returned nothing.
  if (liveModels.length > 0) {
    return liveModels;
  }
  return REAL_GEMINI_WEB_MODELS.map((m) => ({ ...m }));
}

function resolveWireThinkingLevel(mode: ThinkingMode, isNaturallyThinking: boolean, reqRaw: string): number {
  if (mode === 'off' || mode === 'low' || mode === 'minimal') {
    return 1;
  }
  if (mode === 'medium') {
    return 4;
  }
  if (mode === 'high') {
    return 2;
  }
  // auto
  return isNaturallyThinking || reqRaw.includes('thinking') ? 2 : 1;
}

function selectTargetModel(
  liveModels: DiscoveredModel[],
  requestedModel: string,
  thinkingModeInput?: ThinkingMode | string | boolean | null,
  legacyThinkingFlag?: boolean,
): {
  selected: DiscoveredModel;
  label: string;
  extendedThinking: boolean;
  thinkingMode: ThinkingMode;
  thinkWire: number;
} {
  const pool = mergeCandidatePool(liveModels);
  const available = pool.filter((m) => m.isAvailable);
  const candidates = available.length > 0 ? available : pool;

  const reqRaw = (requestedModel || '').trim().toLowerCase();
  const lookup = reqRaw === 'gemini-advanced' ? 'gemini-pro' : reqRaw;
  const resolvedMode = normalizeThinkingMode(thinkingModeInput, legacyThinkingFlag);

  let matched: DiscoveredModel | undefined;

  if (!lookup || lookup === 'default' || lookup === 'auto' || lookup === 'gemini-auto') {
    matched =
      candidates.find((m) => m.modelName.toLowerCase() === 'gemini-auto') || candidates[0];
  } else {
    // 1. Canonical name / modelId precedence (ntthanh2603 resolveGeminiModel)
    matched =
      candidates.find(
        (m) => m.modelName.toLowerCase() === lookup || m.modelId.toLowerCase() === lookup,
      ) || candidates.find((m) => m.aliases.includes(lookup));

    // 2. Normalized & fuzzy category fallback across live account models (preserves backward-compatible aliases)
    if (!matched) {
      const normalized = lookup.replace(/-thinking$/, '');
      matched =
        candidates.find(
          (m) =>
            m.modelName.toLowerCase() === normalized ||
            m.aliases.includes(normalized) ||
            `${m.modelName} ${m.displayName}`.toLowerCase().includes(lookup),
        ) ||
        candidates.find((m) =>
          `${m.modelName} ${m.displayName}`.toLowerCase().includes(normalized),
        );
    }

    if (!matched) {
      if (lookup.includes('lite')) {
        matched = candidates.find((m) =>
          `${m.modelName} ${m.displayName}`.toLowerCase().includes('lite'),
        );
      } else if (lookup.includes('pro') || lookup.includes('neon') || lookup.includes('carbon') || lookup.includes('argon')) {
        matched =
          candidates.find((m) => classifyModelCategory(`${m.modelName} ${m.displayName}`) === 'pro') ||
          candidates.find((m) => classifyModelCategory(`${m.modelName} ${m.displayName}`) === 'research');
      } else if (lookup.includes('thinking')) {
        matched =
          candidates.find((m) => classifyModelCategory(`${m.modelName} ${m.displayName}`) === 'thinking') ||
          candidates.find((m) => classifyModelCategory(`${m.modelName} ${m.displayName}`) === 'pro');
      } else if (lookup.includes('flash') || lookup.includes('hydrogen')) {
        matched =
          candidates.find((m) => classifyModelCategory(`${m.modelName} ${m.displayName}`) === 'flash') ||
          candidates[0];
      }
    }
  }

  let selected = matched || candidates[0] || REAL_GEMINI_WEB_MODELS[0];
  const hay = `${selected.modelName} ${selected.displayName}`.toLowerCase();
  const isAutoModel = hay.includes('auto');
  const isFlashWithoutThinking = hay.includes('flash') && !hay.includes('thinking');
  const isNaturallyThinkingModel =
    !isFlashWithoutThinking &&
    !isAutoModel &&
    (hay.includes('thinking') ||
      hay.includes('reasoning') ||
      hay.includes('pro') ||
      hay.includes('neon') ||
      hay.includes('research') ||
      hay.includes('carbon') ||
      hay.includes('argon'));

  if (resolvedMode === 'low' || resolvedMode === 'minimal') {
    if (!lookup || lookup === 'auto' || lookup === 'gemini-auto') {
      const flashThinking = candidates.find((m) => {
        const h = `${m.modelName} ${m.displayName}`.toLowerCase();
        return h.includes('flash') && h.includes('thinking');
      });
      if (flashThinking) selected = flashThinking;
    }
  } else if (resolvedMode === 'high') {
    if (!lookup || lookup === 'auto' || lookup === 'gemini-auto' || lookup === 'thinking' || lookup === 'gemini-thinking') {
      const deepModel =
        candidates.find((m) => `${m.modelName} ${m.displayName}`.toLowerCase().includes('thinking')) ||
        candidates.find((m) => `${m.modelName} ${m.displayName}`.toLowerCase().includes('pro'));
      if (deepModel) selected = deepModel;
    }
  }

  const thinkWire = resolveWireThinkingLevel(resolvedMode, isNaturallyThinkingModel, lookup);
  const extendedThinking = thinkWire !== 1;

  return {
    selected,
    label: selected.modelName,
    extendedThinking,
    thinkingMode: resolvedMode,
    thinkWire,
  };
}

/** Clean Google web UI citation artifacts & code-fence suffixes (`ntthanh2603` style). */
export function cleanGeminiResponseText(raw: string): string {
  if (!raw) return '';
  let text = raw;
  // Strip googleusercontent placeholder artifact links
  text = text.replace(/https?:\/\/googleusercontent\.com\/(?:\w+\/)+\d+\n*/g, '');
  // Strip [cite_start] and [cite: 1] / [cite: 1, 2, 3] markers
  text = text.replace(/\[cite_start\]\s*/g, '');
  text = text.replace(/\s*\[cite:\s*[\d,\s]+\]/gi, '');
  // Strip code-fence metadata suffixes like ```python?code_reference or ```json?code_stdout
  text = text.replace(/(```[a-zA-Z0-9_+-]*)\?[a-zA-Z0-9_=-]+/g, '$1');
  return text.trim();
}

export function stripMarkdownCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:[a-zA-Z0-9_+-]+)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export function extractValidJsonString(text: string): string | null {
  const candidates: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return null;
  candidates.push(trimmed);
  const unfenced = stripMarkdownCodeFence(trimmed);
  if (unfenced !== trimmed) candidates.push(unfenced);

  // Extract first balanced top-level JSON object or array
  for (const opener of ['{', '[']) {
    const closer = opener === '{' ? '}' : ']';
    const start = unfenced.indexOf(opener);
    const end = unfenced.lastIndexOf(closer);
    if (start !== -1 && end > start) {
      candidates.push(unfenced.slice(start, end + 1));
    }
  }

  for (const candidate of candidates) {
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

async function batchExecute(
  ctx: GeminiSessionContext,
  rpcid: string,
  payloadJsonStr: string,
): Promise<HttpResponseData> {
  const reqid = ctx.reqId;
  ctx.reqId += 100_000;

  const url = new URL(buildGeminiUrl('/_/BardChatUi/data/batchexecute', ctx.authUser));
  url.searchParams.set('rpcids', rpcid);
  url.searchParams.set('hl', ctx.language);
  url.searchParams.set('_reqid', String(reqid));
  url.searchParams.set('rt', 'c');
  url.searchParams.set('source-path', `${getAccountPathPrefix(ctx.authUser)}/app`);
  if (ctx.buildLabel) url.searchParams.set('bl', ctx.buildLabel);
  if (ctx.sessionId) url.searchParams.set('f.sid', ctx.sessionId);

  const batchHeader = [
    1,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    [4, 5, 6, 8],
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    ctx.clientSessionId,
  ];

  const form = new URLSearchParams({
    at: ctx.accessToken,
    'f.req': JSON.stringify([[[rpcid, payloadJsonStr, null, 'generic']]]),
  }).toString();

  return httpsRequestRaw(url.toString(), {
    method: 'POST',
    jar: ctx.cookies,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      Origin: 'https://gemini.google.com',
      Referer: 'https://gemini.google.com/',
      'X-Same-Domain': '1',
      [MODEL_HEADER_KEY]: JSON.stringify(batchHeader),
      'x-goog-ext-73010989-jspb': '[0]',
    },
    body: form,
    timeoutMs: 25_000,
  });
}

function extractSnlm0eToken(html: string): string | null {
  return (
    extractRegexGroup(html, /"SNlM0e"\s*:\s*"([^"]+)"/) ||
    extractRegexGroup(html, /'SNlM0e'\s*:\s*'([^']+)'/) ||
    extractRegexGroup(html, /\["SNlM0e"\s*,\s*"([^"]+)"\]/)
  );
}

async function initSessionFromCredentials(
  input: CookieCredentialsInput,
): Promise<GeminiSessionContext> {
  const jar = buildCookieJarFromInput(input);
  let authUser = sanitizeAuthUser(input.authUser);

  if (!jar.get('__Secure-1PSID')) {
    throw new GeminiWebError(
      'Missing __Secure-1PSID in provided Google cookies.',
      400,
      'COOKIES_INVALID',
    );
  }

  const navHeaders: Record<string, string> = {
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
    'Cache-Control': 'max-age=0',
    Origin: 'https://gemini.google.com',
    Referer: 'https://gemini.google.com/',
    'X-Same-Domain': '1',
  };

  // ntthanh2603 warmup: if NID is absent, touch google.com and gemini.google.com/?hl=en first
  if (!jar.has('NID')) {
    await httpsRequestRaw('https://www.google.com/', {
      method: 'GET',
      jar,
      headers: navHeaders,
      timeoutMs: 12_000,
    }).catch(() => {});
  }

  const tryInitSlot = async (slot: string) =>
    httpsRequestRaw(`${buildGeminiUrl('/app', slot)}?hl=en`, {
      method: 'GET',
      jar,
      headers: navHeaders,
      timeoutMs: 25_000,
    });

  let res = await tryInitSlot(authUser);
  if (res.statusCode === 429) {
    throw new GeminiWebError(
      'Google temporarily rate-limited requests from this server IP (HTTP 429).',
      429,
      'RATE_LIMITED',
    );
  }

  let accessToken = extractSnlm0eToken(res.body);

  // Probe multi-account slots (/u/0, /u/1, /u/2) BEFORE any fallback
  if (!accessToken && !authUser) {
    for (const candidateSlot of ['0', '1', '2']) {
      try {
        const slotRes = await tryInitSlot(candidateSlot);
        const tok = extractSnlm0eToken(slotRes.body);
        if (tok) {
          res = slotRes;
          accessToken = tok;
          authUser = candidateSlot;
          break;
        }
      } catch {
        // Continue probing next slot
      }
    }
  }

  // Warm gemini.google.com/?hl=en once before trying RotateCookies if SNlM0e is still missing
  if (!accessToken) {
    await httpsRequestRaw('https://gemini.google.com/?hl=en', {
      method: 'GET',
      jar,
      headers: navHeaders,
      timeoutMs: 15_000,
    }).catch(() => {});
    res = await tryInitSlot(authUser);
    accessToken = extractSnlm0eToken(res.body);
  }

  if (!accessToken) {
    throw new GeminiWebError(
      'Google session cookies are expired or invalid (SNlM0e token missing). Open a fresh Incognito/Private window, sign in to gemini.google.com, copy the full Cookie header from Network -> otAQ7b, and close the window without signing out.',
      401,
      'AUTH_ERROR',
    );
  }

  return {
    cookies: jar,
    accessToken,
    buildLabel: extractRegexGroup(res.body, /"cfb2h"\s*:\s*"([^"]+)"/),
    sessionId: extractRegexGroup(res.body, /"FdrFJe"\s*:\s*"([^"]+)"/),
    language: extractRegexGroup(res.body, /"TuX5cc"\s*:\s*"([^"]+)"/) || DEFAULT_LANGUAGE,
    pushId: extractRegexGroup(res.body, /"qKIAYe"\s*:\s*"([^"]+)"/) || DEFAULT_PUSH_ID,
    pctx: extractRegexGroup(res.body, /"Ylro7b"\s*:\s*"([^"]+)"/) || '',
    authUser,
    clientSessionId: crypto.randomUUID().toUpperCase(),
    reqId: 10_000 + Math.floor(Math.random() * 89_999),
  };
}

function getRotatedCredentials(
  ctx: GeminiSessionContext,
  input: CookieCredentialsInput,
): { psid: string; psidts: string; cookieHeader: string } | undefined {
  const nextPsid = ctx.cookies.get('__Secure-1PSID') || input.psid || '';
  const nextPsidts = ctx.cookies.get('__Secure-1PSIDTS') || input.psidts || '';
  const nextHeader = formatCookieHeader(ctx.cookies);
  const prevHeader = formatCookieHeader(buildCookieJarFromInput(input));
  if (
    (nextPsid && nextPsid !== (input.psid || '')) ||
    (nextPsidts && nextPsidts !== (input.psidts || '')) ||
    (Boolean(input.cookieHeader) && nextHeader !== prevHeader)
  ) {
    return { psid: nextPsid, psidts: nextPsidts, cookieHeader: nextHeader };
  }
  return undefined;
}

export async function rotateGoogleSessionCookies(input: CookieCredentialsInput): Promise<{
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  // ntthanh2603 refreshSessionHealth pattern: validate /app (SNlM0e) FIRST and passively adopt
  // any Set-Cookie headers. Never blindly call RotateCookies when the session is already healthy.
  const ctx = await initSessionFromCredentials(input);
  sessionCache.set(getCredentialsKey(input), {
    fetchedAt: Date.now(),
    ctx: { ...ctx, cookies: new Map(ctx.cookies) },
  });
  return {
    rotatedCookies: getRotatedCredentials(ctx, input),
  };
}

async function getOrInitSession(
  input: CookieCredentialsInput,
  forceRefresh = false,
): Promise<{ ctx: GeminiSessionContext; wasCached: boolean; cacheKey: string }> {
  const cacheKey = getCredentialsKey(input);
  const now = Date.now();
  if (!forceRefresh) {
    const cached = sessionCache.get(cacheKey);
    if (cached && now - cached.fetchedAt < SESSION_CACHE_TTL_MS) {
      cached.ctx.reqId += 100_000;
      const clonedCtx: GeminiSessionContext = {
        ...cached.ctx,
        cookies: new Map(cached.ctx.cookies),
      };
      return { ctx: clonedCtx, wasCached: true, cacheKey };
    }
  }
  const freshCtx = await initSessionFromCredentials(input);
  sessionCache.set(cacheKey, {
    fetchedAt: now,
    ctx: { ...freshCtx, cookies: new Map(freshCtx.cookies) },
  });
  return { ctx: freshCtx, wasCached: false, cacheKey };
}

export async function discoverGeminiAccountModels(input: CookieCredentialsInput): Promise<{
  models: PublicModelInfo[];
  rawModels: DiscoveredModel[];
  authUser?: string;
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  const { ctx, cacheKey } = await getOrInitSession(input, false);
  let models: DiscoveredModel[] = [];

  try {
    const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
    const parsed = parseModelsFromBatchExec(statusRes.body);
    models = parsed.models;

    if (parsed.statusCode === 1016 && models.length === 0) {
      sessionCache.delete(cacheKey);
      rawModelsCache.delete(cacheKey);
      throw new GeminiWebError(
        'Google session cookies are unauthenticated or expired (1016). Please paste fresh cookies in Cookie Admin.',
        401,
        'AUTH_ERROR',
      );
    }
    if (parsed.statusCode === 1060) {
      throw new GeminiWebError(
        'Gemini web access is not supported in this server region (1060).',
        403,
        'LOCATION_REJECTED',
      );
    }
    if (models.length > 0) {
      rawModelsCache.set(cacheKey, { fetchedAt: Date.now(), models });
    }
  } catch (err) {
    if (err instanceof GeminiWebError) {
      throw err;
    }
    models = [];
  }

  return {
    models: buildPublicModelList(models),
    rawModels: models,
    authUser: ctx.authUser,
    rotatedCookies: getRotatedCredentials(ctx, input),
  };
}

export async function prewarmGeminiSession(input: CookieCredentialsInput): Promise<void> {
  const { ctx, cacheKey } = await getOrInitSession(input, false);
  const cachedModels = rawModelsCache.get(cacheKey);
  if (!cachedModels || Date.now() - cachedModels.fetchedAt >= RAW_MODELS_CACHE_TTL_MS) {
    const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
    const parsed = parseModelsFromBatchExec(statusRes.body);
    if (parsed.models.length > 0) {
      rawModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: parsed.models });
    }
  }
}

function validateUploadUrl(rawUrl: string, endpoint: string): boolean {
  try {
    const u = new URL(rawUrl);
    const base = new URL(endpoint);
    return u.protocol === 'https:' && u.hostname.toLowerCase() === base.hostname.toLowerCase();
  } catch {
    return false;
  }
}

async function uploadImageToGemini(
  ctx: GeminiSessionContext,
  file: UploadedImageInput,
): Promise<{ ref: string; safeName: string; mimeType: string }> {
  const safeName = file.filename.replace(/["\r\n]/g, '_') || 'image.jpg';
  const mimeType = file.mimeType || 'image/jpeg';
  const sizeStr = String(file.buffer.byteLength);

  // ntthanh2603 resumable upload against https://content-push.googleapis.com/upload
  const uploadHeaders: Record<string, string> = {
    Accept: '*/*',
    Authorization: GEMINI_UPLOAD_AUTH,
    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    Origin: 'https://gemini.google.com',
    Referer: 'https://gemini.google.com/',
    'Push-ID': ctx.pushId || DEFAULT_PUSH_ID,
    'X-Goog-Upload-Command': 'start',
    'X-Goog-Upload-Header-Content-Length': sizeStr,
    'X-Goog-Upload-Protocol': 'resumable',
    'X-Tenant-Id': 'bard-storage',
  };

  let lastStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const startHeaders: Record<string, string> = {
        ...uploadHeaders,
        Size: sizeStr,
      };
      const startRes = await httpsRequestRaw(UPLOAD_ENDPOINT_PRIMARY, {
        method: 'POST',
        jar: ctx.cookies,
        headers: startHeaders,
        body: Buffer.from(`File name: ${safeName}`, 'utf8'),
        timeoutMs: 20_000,
      });
      lastStatus = startRes.statusCode;

      const uploadUrlHeader = startRes.headers['x-goog-upload-url'];
      const uploadUrl = Array.isArray(uploadUrlHeader)
        ? uploadUrlHeader[0]?.trim()
        : uploadUrlHeader?.trim();

      if (
        startRes.statusCode >= 200 &&
        startRes.statusCode < 300 &&
        uploadUrl &&
        validateUploadUrl(uploadUrl, UPLOAD_ENDPOINT_PRIMARY)
      ) {
        const finRes = await httpsRequestRaw(uploadUrl, {
          method: 'POST',
          jar: ctx.cookies,
          headers: {
            ...startHeaders,
            'Content-Type': mimeType,
            'X-Goog-Upload-Command': 'upload, finalize',
            'X-Goog-Upload-Offset': '0',
          },
          body: file.buffer,
          timeoutMs: 45_000,
        });
        lastStatus = finRes.statusCode;
        const ref = finRes.body.trim();
        if (finRes.statusCode >= 200 && finRes.statusCode < 300 && ref) {
          return { ref, safeName, mimeType };
        }
      }

      if (![408, 425, 429, 500, 502, 503, 504].includes(lastStatus)) {
        break;
      }
    } catch {
      // Retry transient upload network failures
    }
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }

  // Fallback: Authenticated multipart upload to content-push.googleapis.com/upload
  const boundary = `----GeminiBoundary${crypto.randomBytes(12).toString('hex')}`;
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipartBody = Buffer.concat([headerPart, file.buffer, footerPart]);

  const res = await httpsRequestRaw(UPLOAD_ENDPOINT_PRIMARY, {
    method: 'POST',
    jar: ctx.cookies,
    headers: {
      Accept: '*/*',
      Authorization: GEMINI_UPLOAD_AUTH,
      Origin: 'https://gemini.google.com',
      Referer: 'https://gemini.google.com/',
      'Push-ID': ctx.pushId || DEFAULT_PUSH_ID,
      'X-Tenant-Id': 'bard-storage',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: multipartBody,
    timeoutMs: 45_000,
  });

  if (res.statusCode < 200 || res.statusCode >= 300 || !res.body.trim()) {
    throw new GeminiWebError(
      `Failed to upload image "${safeName}" to Gemini (${res.statusCode || lastStatus}).`,
      502,
      'UPLOAD_FAILED',
    );
  }

  return { ref: res.body.trim(), safeName, mimeType };
}

function extractBardError(value: unknown): { found: boolean; codes: number[] } {
  const codes: number[] = [];
  let found = false;
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
    } else if (typeof node === 'string') {
      if (node.includes('BardErrorInfo')) found = true;
    } else if (typeof node === 'number' && Number.isInteger(node)) {
      codes.push(node);
    }
  };
  walk(value);
  return { found, codes };
}

function isCannedErrorReply(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return false;
  return DEFAULT_ERROR_REPLIES.some((r) => r.trim().toLowerCase() === trimmed);
}

function extractRequestRejection(item: unknown[]): number | null {
  if (item.length < 6) return null;
  if (item[0] !== 'wrb.fr' || item[2] !== null) return null;
  const status = item[5];
  if (!Array.isArray(status) || status.length === 0) return null;
  const code = status[0];
  if (typeof code === 'number' && Number.isInteger(code) && code > 0) {
    return code;
  }
  return null;
}

interface StreamSignals {
  finished: boolean;
  sawAnswer: boolean;
  bardErr: string | null;
  rejectCode: number | null;
}

function inspectFrameLine(rawLine: string, signals: StreamSignals): void {
  const line = rawLine.trim().replace(/^\)\]\}'/, '').trim();
  if (!line.startsWith('[')) return;
  let root: unknown;
  try {
    root = JSON.parse(line);
  } catch {
    return;
  }
  if (!Array.isArray(root)) return;

  for (const item of root) {
    if (!Array.isArray(item) || item.length === 0) continue;
    if (item[0] === 'e') {
      signals.finished = true;
      continue;
    }
    const bardInfo = extractBardError(item);
    if (bardInfo.found) {
      signals.bardErr =
        bardInfo.codes.length > 0
          ? `Google Gemini Web returned an error (BardErrorInfo code [${bardInfo.codes.join(', ')}]).`
          : 'Google Gemini Web returned a BardErrorInfo block.';
      continue;
    }
    const rejectCode = extractRequestRejection(item);
    if (rejectCode !== null) {
      signals.rejectCode = rejectCode;
      continue;
    }
    if (item.length < 3 || typeof item[2] !== 'string') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(item[2]);
    } catch {
      continue;
    }
    if (Array.isArray(payload)) {
      if (Array.isArray(payload[4]) && payload[4].length > 0) {
        signals.sawAnswer = true;
      }
      const fields = payload[2];
      if (fields && typeof fields === 'object' && !Array.isArray(fields) && '7' in fields) {
        signals.sawAnswer = true;
      }
    } else if (payload && typeof payload === 'object' && '7' in payload) {
      signals.sawAnswer = true;
    }
  }
}

function httpsStreamGenerateRaw(
  rawUrl: string,
  options: {
    headers: Record<string, string>;
    body: string;
    jar: Map<string, string>;
    firstResponseTimeoutMs?: number;
    streamIdleTimeoutMs?: number;
  },
): Promise<HttpResponseData> {
  const firstResponseTimeoutMs = options.firstResponseTimeoutMs ?? 45_000;
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 15_000;

  return new Promise((resolve, reject) => {
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      Connection: 'keep-alive',
      ...options.headers,
    };
    const cookieStr = formatCookieHeader(options.jar);
    if (cookieStr) {
      headers.Cookie = cookieStr;
    }
    headers['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));

    let settled = false;
    const signals: StreamSignals = {
      finished: false,
      sawAnswer: false,
      bardErr: null,
      rejectCode: null,
    };
    const chunks: Buffer[] = [];
    let fullBuf = Buffer.alloc(0);
    let scanOffset = 0;
    let statusCode = 0;
    let respHeaders: http.IncomingHttpHeaders = {};
    let idleTimer: NodeJS.Timeout | null = null;

    const clearTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const finishSuccess = (res?: http.IncomingMessage) => {
      if (settled) return;
      settled = true;
      clearTimer();
      try {
        if (res && !res.complete) {
          res.destroy();
        }
      } catch {
        // ignore
      }
      resolve({
        statusCode,
        headers: respHeaders,
        body: (chunks.length > 0 ? Buffer.concat(chunks) : fullBuf).toString('utf8'),
      });
    };

    const finishError = (err: Error, reqRef: http.ClientRequest) => {
      if (settled) return;
      settled = true;
      clearTimer();
      try {
        reqRef.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const toRejectionError = (code: number) => {
      if (code === 3) {
        return new GeminiWebError(
          'Gemini Web rejected the request (status 3, invalid argument); shorten the prompt or reduce image count/size.',
          400,
          'REQUEST_REJECTED',
        );
      }
      return new GeminiWebError(
        `Gemini Web rejected the request (status ${code}) without an answer.`,
        502,
        'RETRYABLE_REJECTED',
      );
    };

    const scanNewLines = () => {
      while (true) {
        const nl = fullBuf.indexOf(10, scanOffset);
        if (nl < 0) break;
        const lineStr = fullBuf.subarray(scanOffset, nl).toString('utf8');
        scanOffset = nl + 1;
        inspectFrameLine(lineStr, signals);
        if (signals.bardErr || signals.rejectCode !== null || signals.finished) break;
      }
    };

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers,
        agent: parsed.protocol === 'https:' ? KEEP_ALIVE_HTTPS_AGENT : undefined,
        maxHeaderSize: MAX_HEADER_SIZE,
      },
      (res) => {
        mergeSetCookies(options.jar, res.headers['set-cookie']);
        statusCode = res.statusCode ?? 0;
        respHeaders = res.headers;

        const armWatchdog = () => {
          clearTimer();
          const waitMs = signals.sawAnswer ? streamIdleTimeoutMs : firstResponseTimeoutMs;
          idleTimer = setTimeout(() => {
            if (signals.sawAnswer && chunks.length > 0) {
              finishSuccess(res);
            } else {
              finishError(
                new GeminiWebError('Timed out waiting for Gemini StreamGenerate response.', 504, 'TIMEOUT'),
                req,
              );
            }
          }, waitMs);
        };

        armWatchdog();

        res.on('data', (chunk: Buffer) => {
          if (settled) return;
          chunks.push(chunk);
          if (statusCode === 200) {
            fullBuf = Buffer.concat(chunks);
            scanNewLines();
            if (signals.bardErr) {
              finishError(new GeminiWebError(signals.bardErr, 502, 'BARD_ERROR'), req);
              try {
                res.destroy();
              } catch {
                // ignore
              }
              return;
            }
            if (signals.rejectCode !== null) {
              finishError(toRejectionError(signals.rejectCode), req);
              try {
                res.destroy();
              } catch {
                // ignore
              }
              return;
            }
            if (signals.finished) {
              finishSuccess(res);
              return;
            }
          }
          armWatchdog();
        });

        res.on('end', () => {
          if (statusCode === 200 && scanOffset < fullBuf.length) {
            inspectFrameLine(fullBuf.subarray(scanOffset).toString('utf8'), signals);
            if (signals.bardErr) {
              finishError(new GeminiWebError(signals.bardErr, 502, 'BARD_ERROR'), req);
              return;
            }
            if (signals.rejectCode !== null) {
              finishError(toRejectionError(signals.rejectCode), req);
              return;
            }
          }
          finishSuccess();
        });

        res.on('error', (err) => {
          if (signals.sawAnswer && chunks.length > 0) {
            finishSuccess();
          } else {
            finishError(err, req);
          }
        });
      },
    );

    req.setTimeout(firstResponseTimeoutMs, () => {
      finishError(
        new GeminiWebError('Timed out waiting for Gemini StreamGenerate response.', 504, 'TIMEOUT'),
        req,
      );
    });

    req.on('error', (err) => {
      if (signals.sawAnswer && chunks.length > 0) {
        finishSuccess();
      } else {
        finishError(err, req);
      }
    });

    req.write(options.body);
    req.end();
  });
}

interface UploadedRefItem {
  ref: string;
  safeName: string;
  mimeType: string;
}

async function executeSingleTurn(params: {
  credentials: CookieCredentialsInput;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
  thinkingMode?: ThinkingMode | string | null;
  extendedThinking?: boolean;
  temporary?: boolean;
  fastMode?: boolean;
  forceFreshSession?: boolean;
  uploadedFilesCache?: UploadedRefItem[];
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
  thinkingMode: ThinkingMode;
  thinkingEnabled: boolean;
  temporary: boolean;
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  const { ctx, wasCached, cacheKey } = await getOrInitSession(
    params.credentials,
    Boolean(params.forceFreshSession),
  );

  let models: DiscoveredModel[] = [];
  const cachedModels = rawModelsCache.get(cacheKey);
  if (cachedModels && Date.now() - cachedModels.fetchedAt < RAW_MODELS_CACHE_TTL_MS) {
    models = cachedModels.models;
  } else {
    const reqKey = (params.requestedModel || '').trim().toLowerCase();
    const fastNonBlocking =
      Boolean(params.fastMode) ||
      !reqKey ||
      reqKey === 'default' ||
      reqKey === 'auto' ||
      reqKey === 'gemini-auto' ||
      reqKey === 'gemini-3.5-flash-lite' ||
      reqKey === 'flash-lite' ||
      reqKey === 'lite';
    if (fastNonBlocking) {
      void batchExecute(ctx, 'otAQ7b', '[]')
        .then((statusRes) => {
          const parsed = parseModelsFromBatchExec(statusRes.body);
          if (parsed.models.length > 0) {
            rawModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: parsed.models });
          }
        })
        .catch(() => {});
    } else {
      try {
        const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
        const parsed = parseModelsFromBatchExec(statusRes.body);
        if (parsed.models.length > 0) {
          models = parsed.models;
          rawModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: parsed.models });
        }
      } catch {
        // Fall back to static list only if otAQ7b fails transiently
      }
    }
  }

  const {
    selected,
    label: modelLabel,
    extendedThinking,
    thinkingMode: resolvedThinkingMode,
    thinkWire,
  } = selectTargetModel(
    models,
    params.requestedModel || 'gemini-2.5-flash',
    params.thinkingMode,
    params.extendedThinking,
  );

  if (selected && !selected.isAvailable) {
    throw new GeminiWebError(
      `Model ${modelLabel} is unavailable for this Google session.`,
      403,
      'MODEL_UNAVAILABLE',
    );
  }

  let reqFileData: unknown[] | null = null;
  if (params.files.length > 0) {
    let uploadedFiles =
      !params.forceFreshSession && params.uploadedFilesCache && params.uploadedFilesCache.length === params.files.length
        ? params.uploadedFilesCache
        : null;
    if (!uploadedFiles) {
      uploadedFiles = await Promise.all(
        params.files.map((file) => uploadImageToGemini(ctx, file)),
      );
      if (params.uploadedFilesCache) {
        params.uploadedFilesCache.splice(0, params.uploadedFilesCache.length, ...uploadedFiles);
      }
    }
    // ntthanh2603 StreamGenerate file attachment shape: [[[file.ID], file.Name], ...]
    reqFileData = uploadedFiles.map((u) => [[u.ref], u.safeName]);
  }

  let cid: string | null = null;
  const isTemporary =
    typeof params.temporary === 'boolean' ? params.temporary : isTemporaryChatEnabled();

  try {
    const reqid = ctx.reqId;
    ctx.reqId += 100_000;

    const genUrl = new URL(
      buildGeminiUrl('/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate', ctx.authUser),
    );
    genUrl.searchParams.set('at', ctx.accessToken);
    genUrl.searchParams.set('hl', ctx.language);
    genUrl.searchParams.set('_reqid', String(reqid));
    genUrl.searchParams.set('rt', 'c');
    if (ctx.buildLabel) genUrl.searchParams.set('bl', ctx.buildLabel);
    if (ctx.sessionId) genUrl.searchParams.set('f.sid', ctx.sessionId);

    const uuidUpper = crypto.randomUUID().toUpperCase();
    const modelNum = selected ? selected.modelNumber : 1;

    // ntthanh2603 81-slot inner request array (inner[79]=modelNumber, inner[80]=thinkingLevel)
    const innerReqList: unknown[] = new Array(81).fill(null);
    innerReqList[0] = reqFileData ? [params.prompt, 0, null, reqFileData, null, null, 0] : [params.prompt];
    innerReqList[1] = [ctx.language];
    innerReqList[2] = DEFAULT_METADATA;
    innerReqList[6] = [1];
    innerReqList[7] = 1;
    innerReqList[10] = 1;
    innerReqList[11] = 0;
    innerReqList[17] = [[0]];
    innerReqList[18] = 0;
    innerReqList[27] = 1;
    innerReqList[30] = [4];
    innerReqList[41] = [1];
    if (isTemporary) {
      innerReqList[45] = 1;
    }
    innerReqList[53] = 0;
    innerReqList[59] = uuidUpper;
    innerReqList[61] = [];
    innerReqList[68] = 1;
    innerReqList[79] = modelNum;
    innerReqList[80] = thinkWire;

    const modelHeaders = selected
      ? buildModelHeader(selected, ctx.clientSessionId, extendedThinking, thinkWire)
      : {};
    const form = new URLSearchParams({
      'f.req': JSON.stringify([null, JSON.stringify(innerReqList)]),
      at: ctx.accessToken,
    }).toString();

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
      Origin: 'https://gemini.google.com',
      Referer: 'https://gemini.google.com/',
      'X-Same-Domain': '1',
      'x-goog-ext-525005358-jspb': `["${uuidUpper}",1]`,
      ...modelHeaders,
    };

    const firstTimeoutMs = getFirstResponseTimeoutMs(extendedThinking);
    const streamIdleTimeoutMs = getStreamIdleTimeoutMs();
    const genRes = await httpsStreamGenerateRaw(genUrl.toString(), {
      jar: ctx.cookies,
      headers: reqHeaders,
      body: form,
      firstResponseTimeoutMs: firstTimeoutMs,
      streamIdleTimeoutMs,
    });

    if ((genRes.statusCode === 401 || genRes.statusCode === 403) && wasCached && !params.forceFreshSession) {
      sessionCache.delete(cacheKey);
      return executeSingleTurn({ ...params, forceFreshSession: true });
    }

    if (genRes.statusCode === 429) {
      throw new GeminiWebError(
        `Model ${modelLabel} is temporarily rate-limited (429). Please retry shortly.`,
        429,
        'RATE_LIMITED',
      );
    }
    if (genRes.statusCode !== 200) {
      throw new GeminiWebError(
        `Gemini StreamGenerate returned HTTP ${genRes.statusCode}. Session cookies may have expired—refresh them in Cookie Admin.`,
        genRes.statusCode === 401 || genRes.statusCode === 403 ? 401 : 502,
        'GENERATE_HTTP_ERROR',
      );
    }

    const frames = parseStreamingFrames(genRes.body);
    let finalText = '';
    const reasoningLabels: string[] = [];

    for (const part of frames) {
      if (!Array.isArray(part)) continue;

      const bardInfo = extractBardError(part);
      if (bardInfo.found) {
        const attachNote =
          params.files.length > 0
            ? ` The request included ${params.files.length} uploaded image(s); an unsupported or corrupted image can also trigger this.`
            : '';
        throw new GeminiWebError(
          `Google Gemini Web returned an error (BardErrorInfo code [${bardInfo.codes.join(', ')}]).${attachNote}`,
          502,
          'BARD_ERROR',
        );
      }

      const rejectCode = extractRequestRejection(part);
      if (rejectCode !== null) {
        if (rejectCode === 3) {
          throw new GeminiWebError(
            'Gemini Web rejected the request (status 3, invalid argument); shorten the prompt or reduce image count/size.',
            400,
            'REQUEST_REJECTED',
          );
        }
        throw new GeminiWebError(
          `Gemini Web rejected the request (status ${rejectCode}) without an answer.`,
          502,
          'RETRYABLE_REJECTED',
        );
      }

      const part5 = part[5];
      const errCode =
        Array.isArray(part5) &&
        Array.isArray(part5[2]) &&
        Array.isArray(part5[2][0]) &&
        Array.isArray(part5[2][0][1])
          ? (part5[2][0][1][0] as unknown)
          : undefined;
      if (errCode === 1037) {
        throw new GeminiWebError(
          `Usage limit exceeded for ${modelLabel} on this Google account (1037). Try gemini-2.5-flash or gemini-3.0-flash.`,
          429,
          'RATE_LIMITED',
        );
      }
      if (errCode === 1060) {
        throw new GeminiWebError(
          'Requests from this server IP are temporarily blocked by Google (1060).',
          429,
          'IP_BLOCKED',
        );
      }
      if (errCode === 1050 || errCode === 1052) {
        throw new GeminiWebError(
          `Model ${modelLabel} is unavailable for this Google session (${errCode}).`,
          503,
          'MODEL_UNAVAILABLE',
        );
      }
      if (errCode === 1013) {
        throw new GeminiWebError('Transient Gemini upstream error (1013).', 502, 'RETRYABLE_1013');
      }
      if (typeof errCode === 'number') {
        throw new GeminiWebError(
          `Gemini returned error code ${errCode}. Try refreshing your cookies in Cookie Admin.`,
          502,
          'GEMINI_WEB_ERROR',
        );
      }

      const innerStr = part[2];
      if (typeof innerStr !== 'string' || !innerStr) continue;

      let partJson: unknown;
      try {
        partJson = JSON.parse(innerStr);
      } catch {
        continue;
      }

      if (partJson && typeof partJson === 'object' && !Array.isArray(partJson)) {
        const field7 = (partJson as Record<string, unknown>)['7'];
        if (Array.isArray(field7) && typeof field7[0] === 'string') {
          const cleaned7 = cleanGeminiResponseText(field7[0]);
          if (cleaned7) finalText = cleaned7;
        }
        continue;
      }

      if (!Array.isArray(partJson)) continue;

      // ntthanh2603 thinking status label: payload[2]["7"][5][0]
      const payload2 = partJson[2];
      if (payload2 && typeof payload2 === 'object' && !Array.isArray(payload2)) {
        const f7 = (payload2 as Record<string, unknown>)['7'];
        if (Array.isArray(f7)) {
          if (typeof f7[0] === 'string' && f7[0]) {
            const cleanedF7 = cleanGeminiResponseText(f7[0]);
            if (cleanedF7) finalText = cleanedF7;
          } else if (Array.isArray(f7[5]) && typeof f7[5][0] === 'string') {
            const lbl = f7[5][0].trim();
            if (lbl && reasoningLabels[reasoningLabels.length - 1] !== lbl) {
              reasoningLabels.push(lbl);
            }
          }
        }
      }

      const mData = partJson[1];
      if (Array.isArray(mData) && typeof mData[0] === 'string' && mData[0]) {
        cid = mData[0];
      }

      const candidates = partJson[4];
      if (!Array.isArray(candidates) || candidates.length === 0) continue;

      const firstCandidate = candidates[0];
      if (!Array.isArray(firstCandidate)) continue;

      let candidateText = '';
      if (Array.isArray(firstCandidate[1]) && typeof firstCandidate[1][0] === 'string') {
        candidateText = firstCandidate[1][0];
      }
      if (
        /^https?:\/\/googleusercontent\.com\/card_content\/\d+/.test(candidateText) &&
        Array.isArray(firstCandidate[22]) &&
        typeof firstCandidate[22][0] === 'string'
      ) {
        candidateText = firstCandidate[22][0];
      }
      const cleaned = cleanGeminiResponseText(candidateText);
      if (cleaned) {
        finalText = cleaned;
      }

      if (
        Array.isArray(firstCandidate[37]) &&
        Array.isArray(firstCandidate[37][0]) &&
        typeof firstCandidate[37][0][0] === 'string'
      ) {
        const cleanedThoughts = cleanGeminiResponseText(firstCandidate[37][0][0]);
        if (cleanedThoughts && reasoningLabels[reasoningLabels.length - 1] !== cleanedThoughts) {
          reasoningLabels.push(cleanedThoughts);
        }
      }
    }

    const finalThoughts = reasoningLabels.join('\n');

    if (isCannedErrorReply(finalText)) {
      throw new GeminiWebError(
        `Gemini returned a canned error reply: "${finalText}"`,
        502,
        'RETRYABLE_ERROR_REPLY',
      );
    }

    if (!finalText) {
      if (wasCached && !params.forceFreshSession) {
        sessionCache.delete(cacheKey);
        return executeSingleTurn({ ...params, forceFreshSession: true });
      }
      throw new GeminiWebError(
        'Gemini returned an empty response. Your cookies may need refreshing in Cookie Admin.',
        502,
        'EMPTY_RESPONSE',
      );
    }

    const cachedEntry = sessionCache.get(cacheKey);
    if (cachedEntry) {
      for (const [k, v] of ctx.cookies.entries()) {
        if (k && v) cachedEntry.ctx.cookies.set(k, v);
      }
    }

    return {
      text: finalText,
      thoughts: finalThoughts,
      model: modelLabel,
      thinkingMode: resolvedThinkingMode,
      thinkingEnabled: extendedThinking,
      temporary: isTemporary,
      rotatedCookies: getRotatedCredentials(ctx, params.credentials),
    };
  } finally {
    // When Temporary Chat (inner[45] = 1) is enabled, Gemini Web never saves the turn to history,
    // so GzXR5e is only needed when temporary=false.
    if (cid && !isTemporary) {
      void batchExecute(ctx, 'GzXR5e', JSON.stringify([cid])).catch(() => {});
    }
  }
}

export async function generateWithGeminiCookies(params: {
  credentials: CookieCredentialsInput;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
  thinkingMode?: ThinkingMode | string | null;
  extendedThinking?: boolean;
  temporary?: boolean;
  fastMode?: boolean;
  jsonMode?: boolean;
  jsonSchema?: unknown;
  maxRetries?: number;
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
  thinkingMode: ThinkingMode;
  thinkingEnabled: boolean;
  temporary: boolean;
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  const maxRetries = Math.max(1, Math.min(params.maxRetries ?? 3, 5));

  const effectivePrompt = params.jsonMode
    ? [
        'Respond with valid JSON ONLY. Do not use markdown code fences and do not include any text outside the JSON.',
        params.jsonSchema
          ? `Match this JSON Schema strictly:\n${JSON.stringify(params.jsonSchema)}`
          : 'Return a single valid JSON object or array.',
        '',
        params.prompt,
      ].join('\n')
    : params.prompt;

  let lastError: unknown = null;
  let result: Awaited<ReturnType<typeof executeSingleTurn>> | null = null;
  const uploadedFilesCache: UploadedRefItem[] = [];
  const baseTemporary =
    typeof params.temporary === 'boolean' ? params.temporary : isTemporaryChatEnabled();
  let currentTemporary = baseTemporary;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      result = await executeSingleTurn({
        credentials: params.credentials,
        prompt: effectivePrompt,
        files: params.files,
        requestedModel: params.requestedModel,
        thinkingMode: params.thinkingMode,
        extendedThinking: params.extendedThinking,
        temporary: currentTemporary,
        fastMode: params.fastMode,
        uploadedFilesCache,
      });
      break;
    } catch (err) {
      lastError = err;
      const isRetryable =
        err instanceof GeminiWebError
          ? err.code === 'TIMEOUT' ||
            err.code === 'RETRYABLE_1013' ||
            err.code === 'RETRYABLE_REJECTED' ||
            err.code === 'RETRYABLE_ERROR_REPLY' ||
            err.code === 'EMPTY_RESPONSE' ||
            err.statusCode >= 500
          : true;
      if (!isRetryable || attempt >= maxRetries) {
        throw err;
      }
      // If a Temporary Chat turn with uploaded images stalled or returned empty,
      // fall back on retry to standard mode + automatic GzXR5e chat deletion.
      if (params.files.length > 0 && currentTemporary) {
        currentTemporary = false;
      }
      await new Promise((r) => setTimeout(r, 350 * attempt));
    }
  }

  if (!result) {
    throw lastError instanceof Error ? lastError : new GeminiWebError('Generation failed.', 500);
  }

  if (params.jsonMode) {
    const validJson = extractValidJsonString(result.text);
    if (validJson) {
      return { ...result, text: validJson };
    }

    // Best-effort single repair attempt (ntthanh2603 style)
    const repairPrompt = [
      effectivePrompt,
      '',
      'Your previous reply was not valid JSON. Reply again with strict JSON ONLY (no markdown fences, no commentary).',
    ].join('\n');

    try {
      const repaired = await executeSingleTurn({
        credentials: params.credentials,
        prompt: repairPrompt,
        files: params.files,
        requestedModel: params.requestedModel,
        thinkingMode: params.thinkingMode,
        extendedThinking: params.extendedThinking,
        temporary: result.temporary,
        fastMode: params.fastMode,
        uploadedFilesCache,
      });
      const repairedJson = extractValidJsonString(repaired.text);
      if (repairedJson) {
        return {
          ...repaired,
          text: repairedJson,
          thoughts: repaired.thoughts || result.thoughts,
          rotatedCookies: repaired.rotatedCookies || result.rotatedCookies,
        };
      }
    } catch {
      // Fall back to cleaned raw output if repair fails
    }
  }

  return result;
}
