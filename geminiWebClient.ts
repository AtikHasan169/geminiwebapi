import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';

const DEFAULT_LANGUAGE = 'en';
const DEFAULT_PUSH_ID = 'feeds/mcudyrk2a4khkz';
const DEFAULT_METADATA = ['', '', '', null, null, null, null, null, null, ''];
const MODEL_HEADER_KEY = 'x-goog-ext-525001261-jspb';
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const MAX_HEADER_SIZE = 256 * 1024; // Google Gemini sends large CSP frame-ancestors headers (>16KB)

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
    description: 'Disables extended reasoning (upstream flag 1) for lowest latency.',
    upstreamFlag: 1,
  },
  {
    id: 'auto',
    label: 'Auto (Model Native)',
    description: 'Uses each model’s native Gemini Web reasoning mode (flag 2 for Thinking/Pro, flag 1 for Flash).',
    upstreamFlag: 2,
  },
  {
    id: 'minimal',
    label: 'Minimal (Quick Check)',
    description: 'Activates upstream Gemini Web reasoning (flag 2) with concise verification.',
    upstreamFlag: 2,
  },
  {
    id: 'low',
    label: 'Low (Fast Thinking)',
    description: 'Activates upstream Gemini Web Flash-Thinking reasoning trace (flag 2).',
    upstreamFlag: 2,
  },
  {
    id: 'medium',
    label: 'Medium (Standard Thinking)',
    description: 'Activates upstream multi-step reasoning trace (flag 2) on the target model.',
    upstreamFlag: 2,
  },
  {
    id: 'high',
    label: 'High (Deep Think)',
    description: 'Activates maximum upstream Gemini Web reasoning depth (flag 2) and full thought trace extraction.',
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
const UPLOAD_HOST_CLIENTS6 = 'https://push.clients6.google.com/upload/';
const UPLOAD_HOST_FALLBACK = 'https://content-push.googleapis.com/upload';

function isTemporaryChatEnabled(): boolean {
  const raw = String(process.env.GEMINI_TEMPORARY ?? 'true').trim().toLowerCase();
  return !['0', 'false', 'no', 'off'].includes(raw);
}

function makeSapisidHash(jar: Map<string, string>): string | null {
  const sapisid = (
    jar.get('SAPISID') ||
    jar.get('__Secure-3PAPISID') ||
    jar.get('__Secure-1PAPISID') ||
    ''
  ).trim();
  if (!sapisid) return null;
  const ts = Math.floor(Date.now() / 1000);
  const digest = crypto
    .createHash('sha1')
    .update(`${ts} ${sapisid} https://gemini.google.com`, 'utf8')
    .digest('hex');
  return `SAPISIDHASH ${ts}_${digest}`;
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

const KEEP_ALIVE_HTTPS_AGENT = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 32,
  maxFreeSockets: 16,
  timeout: 60_000,
});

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
    method: 'GET' | 'POST';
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
          agent: KEEP_ALIVE_HTTPS_AGENT,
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
    const payloadStart = pos + match[1].length;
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
  void clientSessionId;
  const thinkWire =
    typeof thinkWireOverride === 'number' ? thinkWireOverride : extendedThinking ? 2 : 1;
  // zexadev/gemini-web2api-go (gemini.go line 535):
  // Fixed 17-element JSPB array where array index N maps strictly to Protobuf field N+1.
  // Index 4 = hexID, Index 11 = 1 (always fixed), Index 14 = mode, Index 15 = thinkWire,
  // Index 16 = fresh per-request UUID.
  const headerArr: unknown[] = [
    1,
    null,
    null,
    null,
    model.modelId,
    null,
    null,
    0,
    [4, 5, 6, 8],
    null,
    null,
    1,
    null,
    null,
    model.modelNumber,
    thinkWire,
    crypto.randomUUID(),
  ];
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
 * Real Gemini Web upstream model identifiers from zexadev/gemini-web2api-go (Nov 2026 protocol).
 * Includes full backward-compatible aliases so existing API callers and UI presets route to live hex IDs.
 */
export const REAL_GEMINI_WEB_MODELS: DiscoveredModel[] = [
  {
    modelId: 'fbb127bbb056c959',
    modelName: 'gemini-3.6-flash',
    displayName: 'Gemini 3.6 Flash',
    description:
      'Balanced default multimodal Flash model on Gemini Web (zexadev Nov 2026 upstream ID fbb127bbb056c959, mode #1).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: [
      'fbb127bbb056c959',
      'gemini-3.6-flash',
      '3.6-flash',
      // NOTE: 'gemini-2.5-flash' / '2.5-flash' live only on the
      // compat entry below — first-match shadowing (see server).
      'flash',
      'gemini-flash',
    ],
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
      // NOTE: 'gemini-3.0-flash' / '3.0-flash' / 'gemini-3-flash'
      // live only on the compat entry below (first-match shadowing).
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
      // NOTE: 'gemini-2.5-pro' / '2.5-pro' live only on the compat
      // entry below (first-match shadowing).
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
      // NOTE: 'gemini-3.0-pro' / '3.0-pro' / 'gemini-3-pro' live only
      // on the compat entry below (first-match shadowing).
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
  {
    // Live-discovered friendly IDs from the Gemini website's own
    // picker, pinned with their real upstream hexes (verified
    // against live /api/models 2026-12-01). See the matching entries
    // in api/gemini_service.py for why they must be pinned.
    modelId: '56fdd199312815e2',
    modelName: 'gemini-everyday-help',
    displayName: 'Everyday help',
    description: 'Live Gemini Web picker entry (upstream ID 56fdd199312815e2, mode #1).',
    capacity: 1,
    capacityField: 12,
    modelNumber: 1,
    isAvailable: true,
    aliases: ['gemini-everyday-help'],
    liveDiscovered: false,
  },
  {
    modelId: 'e6fa609c3fa255c0',
    modelName: 'gemini-deeper-analysis-neon',
    displayName: 'Deeper analysis',
    description: 'Live Gemini Web picker entry (upstream ID e6fa609c3fa255c0, mode #3).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 3,
    isAvailable: true,
    aliases: ['gemini-deeper-analysis-neon'],
    liveDiscovered: false,
  },
  {
    modelId: '95a4c0abcba24364',
    modelName: 'gemini-code-and-complex-work-carbon',
    displayName: 'Code and complex work',
    description: 'Live Gemini Web picker entry (upstream ID 95a4c0abcba24364, mode #8).',
    capacity: 2,
    capacityField: 12,
    modelNumber: 8,
    isAvailable: true,
    aliases: ['gemini-code-and-complex-work-carbon'],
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
  const pool: DiscoveredModel[] = [...REAL_GEMINI_WEB_MODELS];
  const seenIds = new Set(pool.map((m) => m.modelId.toLowerCase()));
  const seenNames = new Set(pool.map((m) => m.modelName.toLowerCase()));
  for (const live of liveModels) {
    const lid = live.modelId.toLowerCase();
    const lname = live.modelName.toLowerCase();
    if (lid && !seenIds.has(lid) && !seenNames.has(lname)) {
      pool.push(live);
      seenIds.add(lid);
      seenNames.add(lname);
    }
  }
  return pool;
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
} {
  const pool = mergeCandidatePool(liveModels);
  const available = pool.filter((m) => m.isAvailable);
  const candidates = available.length > 0 ? available : pool;

  const reqRaw = (requestedModel || '').trim().toLowerCase();
  const resolvedMode = normalizeThinkingMode(thinkingModeInput, legacyThinkingFlag);

  let matched: DiscoveredModel | undefined;

  if (!reqRaw || reqRaw === 'default' || reqRaw === 'auto' || reqRaw === 'gemini-auto') {
    matched = candidates[0];
  } else {
    matched = candidates.find(
      (m) =>
        m.modelName.toLowerCase() === reqRaw ||
        m.modelId.toLowerCase() === reqRaw ||
        m.aliases.includes(reqRaw),
    );

    if (!matched) {
      const normalized = reqRaw.replace(/-thinking$/, '');
      matched =
        candidates.find(
          (m) =>
            m.modelName.toLowerCase() === normalized ||
            m.aliases.includes(normalized) ||
            `${m.modelName} ${m.displayName}`.toLowerCase().includes(reqRaw),
        ) ||
        candidates.find((m) =>
          `${m.modelName} ${m.displayName}`.toLowerCase().includes(normalized),
        );
    }
  }

  let selected = matched || candidates[0] || REAL_GEMINI_WEB_MODELS[0];
  const hay = `${selected.modelName} ${selected.displayName}`.toLowerCase();
  const isFlashWithoutThinking = hay.includes('flash') && !hay.includes('thinking');
  const isNaturallyThinkingModel =
    !isFlashWithoutThinking &&
    (hay.includes('thinking') || hay.includes('pro') || hay.includes('research') || selected.modelNumber >= 2);

  let extendedThinking = false;
  if (resolvedMode === 'off') {
    extendedThinking = false;
  } else if (resolvedMode === 'auto') {
    extendedThinking = isNaturallyThinkingModel || reqRaw.includes('thinking');
  } else if (resolvedMode === 'minimal' || resolvedMode === 'low') {
    extendedThinking = true;
    // If user requested low/fast thinking on a generic default, prefer a Flash-Thinking model if live-discovered
    if (!reqRaw || reqRaw === 'auto' || reqRaw === 'gemini-auto') {
      const flashThinking = candidates.find((m) => {
        const h = `${m.modelName} ${m.displayName}`.toLowerCase();
        return h.includes('flash') && h.includes('thinking');
      });
      if (flashThinking) selected = flashThinking;
    }
  } else if (resolvedMode === 'medium') {
    extendedThinking = true;
  } else if (resolvedMode === 'high') {
    extendedThinking = true;
    // If user didn't lock a specific model (or asked for generic thinking), route to best Thinking/Pro model
    if (!reqRaw || reqRaw === 'auto' || reqRaw === 'gemini-auto' || reqRaw === 'thinking' || reqRaw === 'gemini-thinking') {
      const deepModel =
        candidates.find((m) => `${m.modelName} ${m.displayName}`.toLowerCase().includes('thinking')) ||
        candidates.find((m) => `${m.modelName} ${m.displayName}`.toLowerCase().includes('pro'));
      if (deepModel) selected = deepModel;
    }
  }

  return {
    selected,
    label: selected.modelName,
    extendedThinking,
    thinkingMode: resolvedMode,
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
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Upgrade-Insecure-Requests': '1',
  };

  const tryInitSlot = async (slot: string) =>
    httpsRequestRaw(buildGeminiUrl('/app', slot), {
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
  if (!accessToken) {
    const rotateJar = new Map<string, string>();
    for (const k of ['__Secure-1PSID', '__Secure-1PSIDTS']) {
      const v = jar.get(k);
      if (v) rotateJar.set(k, v);
    }
    await httpsRequestRaw('https://accounts.google.com/RotateCookies', {
      method: 'POST',
      jar: rotateJar,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://accounts.google.com',
      },
      body: '[000,"-0000000000000000000"]',
      timeoutMs: 15_000,
    }).catch(() => {});
    for (const [k, v] of rotateJar.entries()) {
      if (k && v) jar.set(k, v);
    }

    res = await tryInitSlot(authUser);
    accessToken = extractSnlm0eToken(res.body);
  }

  // Probe multi-account slots (/u/0, /u/1, /u/2) if authUser was not explicitly set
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
  const jar = buildCookieJarFromInput(input);
  if (!jar.get('__Secure-1PSID')) {
    throw new GeminiWebError(
      'Missing __Secure-1PSID in stored Google cookies.',
      400,
      'COOKIES_INVALID',
    );
  }

  // Proactively call RotateCookies with only 1PSID & 1PSIDTS (zexadev rotate.go) before verifying SNlM0e on /app
  const rotateJar = new Map<string, string>();
  for (const k of ['__Secure-1PSID', '__Secure-1PSIDTS']) {
    const v = jar.get(k);
    if (v) rotateJar.set(k, v);
  }
  await httpsRequestRaw('https://accounts.google.com/RotateCookies', {
    method: 'POST',
    jar: rotateJar,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://accounts.google.com',
    },
    body: '[000,"-0000000000000000000"]',
    timeoutMs: 15_000,
  }).catch(() => {});
  for (const [k, v] of rotateJar.entries()) {
    if (k && v) jar.set(k, v);
  }

  const refreshedInput: CookieCredentialsInput = {
    cookieHeader: input.cookieHeader ? formatCookieHeader(jar) : undefined,
    psid: jar.get('__Secure-1PSID') || input.psid,
    psidts: jar.get('__Secure-1PSIDTS') || input.psidts,
    authUser: input.authUser,
  };

  const ctx = await initSessionFromCredentials(refreshedInput);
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

async function uploadImageToGemini(
  ctx: GeminiSessionContext,
  file: UploadedImageInput,
): Promise<{ ref: string; safeName: string; mimeType: string }> {
  const safeName = file.filename.replace(/["\r\n]/g, '_') || 'image.jpg';
  const mimeType = file.mimeType || 'image/jpeg';
  const sizeStr = String(file.buffer.byteLength);

  const clients6StartUrl =
    ctx.authUser && ctx.authUser !== '0'
      ? `${UPLOAD_HOST_CLIENTS6}?authuser=${encodeURIComponent(ctx.authUser)}`
      : UPLOAD_HOST_CLIENTS6;

  const baseHeaders: Record<string, string> = {
    Origin: 'https://gemini.google.com',
    Referer: 'https://gemini.google.com/',
    'X-Tenant-Id': 'bard-storage',
    'Push-ID': ctx.pushId || DEFAULT_PUSH_ID,
    Accept: '*/*',
    'Sec-CH-UA': '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
    'Sec-Fetch-Site': 'same-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
  if (ctx.pctx) {
    baseHeaders['X-Client-Pctx'] = ctx.pctx;
  }

  for (const [startUrl, includeBasicAuth] of [
    [clients6StartUrl, false],
    [UPLOAD_HOST_FALLBACK, true],
  ] as const) {
    try {
      const startHeaders: Record<string, string> = {
        ...baseHeaders,
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Header-Content-Length': sizeStr,
      };
      if (includeBasicAuth) {
        startHeaders.Authorization = GEMINI_UPLOAD_AUTH;
        startHeaders.Size = sizeStr;
      }

      const startRes = await httpsRequestRaw(startUrl, {
        method: 'POST',
        jar: ctx.cookies,
        headers: startHeaders,
        body: Buffer.from(`File name: ${safeName}`, 'utf8'),
        timeoutMs: 30_000,
      });

      const uploadUrlHeader = startRes.headers['x-goog-upload-url'];
      const uploadUrl = Array.isArray(uploadUrlHeader)
        ? uploadUrlHeader[0]?.trim()
        : uploadUrlHeader?.trim();

      if (startRes.statusCode >= 200 && startRes.statusCode < 300 && uploadUrl) {
        const finalHeaders: Record<string, string> = {
          ...baseHeaders,
          'Content-Type': includeBasicAuth
            ? mimeType
            : 'application/x-www-form-urlencoded;charset=utf-8',
          'X-Goog-Upload-Command': 'upload, finalize',
          'X-Goog-Upload-Offset': '0',
        };
        if (includeBasicAuth) {
          finalHeaders.Authorization = GEMINI_UPLOAD_AUTH;
        }

        const finRes = await httpsRequestRaw(uploadUrl, {
          method: 'POST',
          jar: ctx.cookies,
          headers: finalHeaders,
          body: file.buffer,
          timeoutMs: 45_000,
        });
        const ref = finRes.body.trim();
        if (finRes.statusCode >= 200 && finRes.statusCode < 300 && ref.startsWith('/')) {
          return { ref, safeName, mimeType };
        }
      }
    } catch {
      // Try next upload endpoint
    }
  }

  // Fallback: Authenticated multipart upload
  const boundary = `----GeminiBoundary${crypto.randomBytes(12).toString('hex')}`;
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    'utf8',
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipartBody = Buffer.concat([headerPart, file.buffer, footerPart]);

  const res = await httpsRequestRaw(UPLOAD_HOST_FALLBACK, {
    method: 'POST',
    jar: ctx.cookies,
    headers: {
      ...baseHeaders,
      Authorization: GEMINI_UPLOAD_AUTH,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
    },
    body: multipartBody,
    timeoutMs: 45_000,
  });

  if (res.statusCode < 200 || res.statusCode >= 300 || !res.body.trim()) {
    throw new GeminiWebError(
      `Failed to upload image "${safeName}" to Gemini (${res.statusCode}).`,
      502,
      'UPLOAD_FAILED',
    );
  }

  return { ref: res.body.trim(), safeName, mimeType };
}

function inspectStreamProgress(rawText: string): {
  sawDone: boolean;
  sawError: boolean;
  hasAnswer: boolean;
} {
  const frames = parseStreamingFrames(rawText);
  let sawDone = false;
  let sawError = false;
  let hasAnswer = false;

  for (const part of frames) {
    if (!Array.isArray(part) || part.length === 0) continue;
    if (part[0] === 'e') {
      sawDone = true;
      continue;
    }

    const part5 = part[5];
    if (
      Array.isArray(part5) &&
      Array.isArray(part5[2]) &&
      Array.isArray(part5[2][0]) &&
      Array.isArray(part5[2][0][1]) &&
      typeof part5[2][0][1][0] === 'number'
    ) {
      sawError = true;
      continue;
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
      if (Array.isArray(field7) && typeof field7[0] === 'string' && field7[0].trim()) {
        hasAnswer = true;
      }
      continue;
    }

    if (!Array.isArray(partJson)) continue;
    const candidates = partJson[4];
    if (!Array.isArray(candidates) || candidates.length === 0) continue;
    const firstCand = candidates[0];
    if (!Array.isArray(firstCand)) continue;
    if (
      Array.isArray(firstCand[1]) &&
      typeof firstCand[1][0] === 'string' &&
      firstCand[1][0].trim()
    ) {
      hasAnswer = true;
    }
  }

  return { sawDone, sawError, hasAnswer };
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
  const streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 10_000;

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
    let hasAnswer = false;
    const chunks: Buffer[] = [];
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
        res?.destroy();
      } catch {
        // ignore
      }
      resolve({
        statusCode,
        headers: respHeaders,
        body: Buffer.concat(chunks).toString('utf8'),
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

    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers,
        agent: KEEP_ALIVE_HTTPS_AGENT,
        maxHeaderSize: MAX_HEADER_SIZE,
      },
      (res) => {
        mergeSetCookies(options.jar, res.headers['set-cookie']);
        statusCode = res.statusCode ?? 0;
        respHeaders = res.headers;

        const armWatchdog = () => {
          clearTimer();
          const waitMs = hasAnswer ? streamIdleTimeoutMs : firstResponseTimeoutMs;
          idleTimer = setTimeout(() => {
            if (hasAnswer && chunks.length > 0) {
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
          if (statusCode === 200 && (chunk.includes(10) || chunks.length === 1)) {
            const currentText = Buffer.concat(chunks).toString('utf8');
            const progress = inspectStreamProgress(currentText);
            if (progress.hasAnswer) {
              hasAnswer = true;
            }
            if (progress.sawDone || progress.sawError) {
              finishSuccess(res);
              return;
            }
          }
          armWatchdog();
        });

        res.on('end', () => {
          finishSuccess();
        });

        res.on('error', (err) => {
          if (hasAnswer && chunks.length > 0) {
            finishSuccess();
          } else {
            finishError(err, req);
          }
        });
      },
    );

    req.on('error', (err) => {
      if (hasAnswer && chunks.length > 0) {
        finishSuccess();
      } else {
        finishError(err, req);
      }
    });

    req.write(options.body);
    req.end();
  });
}

async function executeSingleTurn(params: {
  credentials: CookieCredentialsInput;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
  thinkingMode?: ThinkingMode | string | null;
  extendedThinking?: boolean;
  forceFreshSession?: boolean;
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
  thinkingMode: ThinkingMode;
  thinkingEnabled: boolean;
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
    // Warm otAQ7b in background without blocking StreamGenerate (zexadev protocol)
    void batchExecute(ctx, 'otAQ7b', '[]')
      .then((statusRes) => {
        const parsed = parseModelsFromBatchExec(statusRes.body);
        if (parsed.models.length > 0) {
          rawModelsCache.set(cacheKey, { fetchedAt: Date.now(), models: parsed.models });
        }
      })
      .catch(() => {});
  }

  const {
    selected,
    label: modelLabel,
    extendedThinking,
    thinkingMode: resolvedThinkingMode,
  } = selectTargetModel(
    models,
    params.requestedModel || 'gemini-3.6-flash',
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
    const uploadedFiles = await Promise.all(
      params.files.map((file) => uploadImageToGemini(ctx, file)),
    );
    // Exact browser-captured file tuple shape from zexadev/gemini-web2api-go (gemini.go line 326):
    // [[[ref, 1, null, mime], filename, null, null, null, null, null, null, [0]], ...]
    reqFileData = uploadedFiles.map((u) => [
      [u.ref, 1, null, u.mimeType],
      u.safeName,
      null,
      null,
      null,
      null,
      null,
      null,
      [0],
    ]);
  }

  let cid: string | null = null;
  const isTemporary = isTemporaryChatEnabled();

  try {
    const reqid = ctx.reqId;
    ctx.reqId += 100_000;

    const genUrl = new URL(
      buildGeminiUrl('/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate', ctx.authUser),
    );
    genUrl.searchParams.set('hl', ctx.language);
    genUrl.searchParams.set('_reqid', String(reqid));
    genUrl.searchParams.set('rt', 'c');
    if (ctx.buildLabel) genUrl.searchParams.set('bl', ctx.buildLabel);
    if (ctx.sessionId) genUrl.searchParams.set('f.sid', ctx.sessionId);

    const uuidUpper = crypto.randomUUID().toUpperCase();
    const modelNum = selected ? selected.modelNumber : 1;
    const thinkWire =
      resolvedThinkingMode === 'medium' && modelNum === 8 ? 4 : extendedThinking ? 2 : 1;

    // zexadev/gemini-web2api-go (gemini.go line 582): 99-slot inner request array
    const innerReqList: unknown[] = new Array(99).fill(null);
    innerReqList[0] = [params.prompt, 0, null, reqFileData, null, null, 0];
    innerReqList[1] = [ctx.language];
    innerReqList[2] = DEFAULT_METADATA;
    innerReqList[6] = [0];
    innerReqList[7] = 1; // STREAMING_FLAG_INDEX
    innerReqList[10] = 1;
    innerReqList[11] = 0;
    innerReqList[17] = [[0]];
    innerReqList[18] = 0;
    innerReqList[27] = 1;
    innerReqList[30] = [4];
    innerReqList[41] = [1];
    if (isTemporary) {
      innerReqList[45] = 1; // TEMPORARY_CHAT_FLAG_INDEX
    }
    innerReqList[53] = 0;
    innerReqList[59] = uuidUpper;
    innerReqList[61] = [];
    innerReqList[68] = 1;
    innerReqList[79] = modelNum;
    innerReqList[80] = thinkWire;
    innerReqList[91] = 0;
    innerReqList[96] = thinkWire !== 1 ? 1 : 0;

    // Mode 8 (4 Carbon / 4 Argon) anti-hang payload slots (zexadev gemini.go line 608)
    if (modelNum === 8) {
      innerReqList[6] = [1];
      innerReqList[30] = [];
      innerReqList[49] = 40;
      innerReqList[68] = 2;
      innerReqList[83] = 1;
      innerReqList[91] = 1;
      innerReqList[96] = 1;
      innerReqList[98] = 1;
    }

    const modelHeaders = selected
      ? buildModelHeader(selected, ctx.clientSessionId, extendedThinking, thinkWire)
      : {};
    const form = new URLSearchParams({
      'f.req': JSON.stringify([null, JSON.stringify(innerReqList)]),
      at: ctx.accessToken,
    }).toString();

    const reqHeaders: Record<string, string> = {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      Origin: 'https://gemini.google.com',
      Referer: buildGeminiUrl('/app', ctx.authUser),
      'X-Same-Domain': '1',
      'X-Goog-AuthUser': ctx.authUser || '0',
      'x-goog-ext-525005358-jspb': `["${uuidUpper}",1]`,
      'Sec-CH-UA': '"Chromium";v="134", "Not:A-Brand";v="24", "Google Chrome";v="134"',
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': '"Windows"',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      ...modelHeaders,
    };
    const sapisidAuth = makeSapisidHash(ctx.cookies);
    if (sapisidAuth) {
      reqHeaders.Authorization = sapisidAuth;
    }

    let genRes: HttpResponseData;
    try {
      genRes = await httpsStreamGenerateRaw(genUrl.toString(), {
        jar: ctx.cookies,
        headers: reqHeaders,
        body: form,
        firstResponseTimeoutMs: 15_000,
        streamIdleTimeoutMs: 5_000,
      });
    } catch (streamErr) {
      // zexadev CHANGELOG v4.29: Free Google accounts silently hang on paid-only Mode 3 / Mode 8.
      // Automatically fall back to Gemini 4 Hydrogen (Mode 1) on first-frame timeout.
      if (
        streamErr instanceof GeminiWebError &&
        streamErr.code === 'TIMEOUT' &&
        (modelNum === 3 || modelNum === 8)
      ) {
        return executeSingleTurn({
          ...params,
          requestedModel: 'gemini-4-hydrogen',
        });
      }
      throw streamErr;
    }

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
    let finalThoughts = '';

    for (const part of frames) {
      if (!Array.isArray(part)) continue;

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
        if (cleanedThoughts) {
          finalThoughts = cleanedThoughts;
        }
      }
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
      rotatedCookies: getRotatedCredentials(ctx, params.credentials),
    };
  } finally {
    // When Temporary Chat (inner[45] = 1) is enabled, Gemini Web never saves the turn to history,
    // so GzXR5e is only needed when GEMINI_TEMPORARY=false.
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
  jsonMode?: boolean;
  jsonSchema?: unknown;
  maxRetries?: number;
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
  thinkingMode: ThinkingMode;
  thinkingEnabled: boolean;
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

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      result = await executeSingleTurn({
        credentials: params.credentials,
        prompt: effectivePrompt,
        files: params.files,
        requestedModel: params.requestedModel,
        thinkingMode: params.thinkingMode,
        extendedThinking: params.extendedThinking,
      });
      break;
    } catch (err) {
      lastError = err;
      const isRetryable =
        err instanceof GeminiWebError
          ? err.code === 'RETRYABLE_1013' || err.code === 'EMPTY_RESPONSE' || err.statusCode >= 500
          : true;
      if (!isRetryable || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 400 * attempt));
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
