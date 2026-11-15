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

export interface PublicModelInfo {
  id: string;
  displayName: string;
  category: 'auto' | 'pro' | 'flash' | 'thinking' | 'other';
  supportsThinking: boolean;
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
}

interface GeminiSessionContext {
  cookies: Map<string, string>;
  accessToken: string;
  buildLabel: string | null;
  sessionId: string | null;
  language: string;
  pushId: string;
  authUser: string;
  clientSessionId: string;
  reqId: number;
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
): Record<string, string> {
  const tail = model.capacityField === 13 ? `null,${model.capacity}` : `${model.capacity}`;
  const headerArr = JSON.parse(
    `[1,null,null,null,${JSON.stringify(model.modelId)},null,null,0,[4,5,6,8],null,null,${tail},null,null,${model.modelNumber}]`,
  ) as unknown[];
  headerArr.push(extendedThinking ? 2 : 1, clientSessionId);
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
      const verMatch = /\b(\d+)(?:\.\d+)?\b/.exec(displayName);
      const majorVer = verMatch?.[1] || null;
      let primaryName = `gemini-${modelId}`;

      if (categoryName) {
        const slug = categoryName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
        aliases.add(categoryName.toLowerCase());
        aliases.add(slug);
        aliases.add(`gemini-${slug}`);
        if (majorVer) aliases.add(`gemini-${majorVer}-${slug}`);
        primaryName = `gemini-${slug}`;
      }
      if (displayName) {
        const dSlug = displayName.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
        aliases.add(displayName.toLowerCase());
        aliases.add(dSlug);
        aliases.add(`gemini-${dSlug}`);
        if (!categoryName) primaryName = `gemini-${dSlug}`;
      }
      aliases.add(primaryName);

      models.push({
        modelId,
        modelName: primaryName,
        displayName: displayName || categoryName || modelId,
        description,
        capacity,
        capacityField,
        modelNumber,
        isAvailable: !(unauth && models.length > 0),
        aliases: Array.from(aliases),
      });
    }

    return { statusCode, models };
  }
  return { statusCode: null, models: [] };
}

export function classifyModelCategory(name: string): PublicModelInfo['category'] {
  const lower = name.toLowerCase();
  if (lower.includes('auto')) return 'auto';
  if (lower.includes('thinking')) return 'thinking';
  if (lower.includes('flash')) return 'flash';
  if (lower.includes('pro') || lower.includes('advanced')) return 'pro';
  return 'other';
}

const ALL_PROTOCOLS: Array<'multipart' | 'openai' | 'claude' | 'gemini'> = [
  'multipart',
  'openai',
  'claude',
  'gemini',
];

export function buildPublicModelList(discovered: DiscoveredModel[]): PublicModelInfo[] {
  const seen = new Set<string>();
  const list: PublicModelInfo[] = [
    {
      id: 'gemini-auto',
      displayName: 'Gemini Auto (Account Default)',
      category: 'auto',
      supportsThinking: true,
      supportsVision: true,
      protocols: ALL_PROTOCOLS,
      isAvailable: true,
      isAlias: true,
      description: 'Routes to your Google account default model tier automatically.',
    },
  ];
  seen.add('gemini-auto');

  for (const m of discovered) {
    if (!m.isAvailable) continue;
    const key = m.modelName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: m.modelName,
      displayName: m.displayName || m.modelName,
      category: classifyModelCategory(`${m.modelName} ${m.displayName}`),
      supportsThinking: true,
      supportsVision: true,
      protocols: ALL_PROTOCOLS,
      isAvailable: true,
      isAlias: false,
      description: m.description || `Discovered live from Google account (${m.modelId}).`,
    });
  }

  for (const alias of [
    {
      id: 'gemini-pro',
      displayName: 'Gemini Pro (Best Available Pro)',
      category: 'pro' as const,
      description: 'Selects the highest available Pro/Advanced tier on your account.',
    },
    {
      id: 'gemini-flash',
      displayName: 'Gemini Flash (Fast)',
      category: 'flash' as const,
      description: 'Selects the fastest available Flash tier on your account.',
    },
    {
      id: 'gemini-thinking',
      displayName: 'Gemini Thinking (Extended Reasoning)',
      category: 'thinking' as const,
      description: 'Enables extended reasoning mode on the best compatible model.',
    },
  ]) {
    if (!seen.has(alias.id)) {
      seen.add(alias.id);
      list.push({
        ...alias,
        supportsThinking: true,
        supportsVision: true,
        protocols: ALL_PROTOCOLS,
        isAvailable: true,
        isAlias: true,
      });
    }
  }

  return list;
}

function selectTargetModel(
  models: DiscoveredModel[],
  requestedModel: string,
  requestedThinking: boolean,
): { selected: DiscoveredModel | null; label: string; extendedThinking: boolean } {
  const reqRaw = (requestedModel || 'gemini-auto').trim().toLowerCase();
  let extendedThinking = requestedThinking || reqRaw.includes('thinking');

  if (reqRaw === 'gemini-auto' || reqRaw === 'auto' || reqRaw === 'default' || !reqRaw) {
    return {
      selected: models.find((m) => m.isAvailable) || null,
      label: models[0]?.modelName || 'gemini-auto',
      extendedThinking,
    };
  }

  if (reqRaw === 'gemini-thinking' || reqRaw === 'thinking') {
    extendedThinking = true;
    const thinkingMatch = models.find((m) =>
      `${m.modelName} ${m.displayName}`.toLowerCase().includes('thinking'),
    );
    if (thinkingMatch) {
      return { selected: thinkingMatch, label: thinkingMatch.modelName, extendedThinking: true };
    }
    const proFallback = models.find((m) =>
      `${m.modelName} ${m.displayName}`.toLowerCase().includes('pro'),
    );
    return {
      selected: proFallback || models[0] || null,
      label: proFallback?.modelName || 'gemini-thinking',
      extendedThinking: true,
    };
  }

  if (reqRaw === 'pro' || reqRaw === 'gemini-pro' || reqRaw === 'gemini-advanced') {
    const proModels = models
      .filter((m) => {
        const hay = `${m.modelName} ${m.displayName}`.toLowerCase();
        return (hay.includes('pro') || hay.includes('advanced')) && !hay.includes('flash');
      })
      .sort((a, b) => b.displayName.localeCompare(a.displayName));
    if (proModels.length > 0) {
      return { selected: proModels[0], label: proModels[0].modelName, extendedThinking };
    }
    if (models.length > 0) {
      return { selected: models[0], label: models[0].modelName, extendedThinking };
    }
    return { selected: null, label: 'gemini-pro', extendedThinking };
  }

  if (reqRaw === 'flash' || reqRaw === 'gemini-flash') {
    const flashModels = models
      .filter((m) => `${m.modelName} ${m.displayName}`.toLowerCase().includes('flash'))
      .sort((a, b) => b.displayName.localeCompare(a.displayName));
    if (flashModels.length > 0) {
      return { selected: flashModels[0], label: flashModels[0].modelName, extendedThinking };
    }
    return { selected: models[0] || null, label: models[0]?.modelName || 'gemini-flash', extendedThinking };
  }

  const normalized = reqRaw.replace(/-thinking$/, '');
  const exact = models.find(
    (m) =>
      m.modelName.toLowerCase() === reqRaw ||
      m.modelName.toLowerCase() === normalized ||
      m.aliases.includes(reqRaw) ||
      m.aliases.includes(normalized),
  );
  if (exact) return { selected: exact, label: exact.modelName, extendedThinking };

  const partial = models.find((m) =>
    `${m.modelName} ${m.displayName}`.toLowerCase().includes(normalized),
  );
  if (partial) return { selected: partial, label: partial.modelName, extendedThinking };

  return { selected: models[0] || null, label: reqRaw, extendedThinking };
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
    extractRegexGroup(html, /'SNlM0e'\s*:\s*'([^']+)'/)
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
    await httpsRequestRaw('https://accounts.google.com/RotateCookies', {
      method: 'POST',
      jar,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://accounts.google.com',
      },
      body: '[000,"-0000000000000000000"]',
      timeoutMs: 15_000,
    }).catch(() => {});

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

  // Proactively call RotateCookies before verifying SNlM0e on /app
  await httpsRequestRaw('https://accounts.google.com/RotateCookies', {
    method: 'POST',
    jar,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://accounts.google.com',
    },
    body: '[000,"-0000000000000000000"]',
    timeoutMs: 15_000,
  }).catch(() => {});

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

export async function discoverGeminiAccountModels(input: CookieCredentialsInput): Promise<{
  models: PublicModelInfo[];
  rawModels: DiscoveredModel[];
  authUser?: string;
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  const ctx = await initSessionFromCredentials(input);
  let models: DiscoveredModel[] = [];

  try {
    const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
    const parsed = parseModelsFromBatchExec(statusRes.body);
    models = parsed.models;

    if (parsed.statusCode === 1016 && models.length === 0) {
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
): Promise<string> {
  const boundary = `----GeminiBoundary${crypto.randomBytes(12).toString('hex')}`;
  const safeName = file.filename.replace(/["\r\n]/g, '_') || 'image.jpg';
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: ${file.mimeType}\r\n\r\n`,
    'utf8',
  );
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const multipartBody = Buffer.concat([headerPart, file.buffer, footerPart]);

  const res = await httpsRequestRaw('https://content-push.googleapis.com/upload', {
    method: 'POST',
    jar: ctx.cookies,
    headers: {
      Origin: 'https://gemini.google.com',
      Referer: 'https://gemini.google.com/',
      'X-Tenant-Id': 'bard-storage',
      'Push-ID': ctx.pushId,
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

  return res.body.trim();
}

async function executeSingleTurn(params: {
  credentials: CookieCredentialsInput;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
  extendedThinking?: boolean;
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
  rotatedCookies?: { psid: string; psidts: string; cookieHeader: string };
}> {
  const ctx = await initSessionFromCredentials(params.credentials);
  let models: DiscoveredModel[] = [];

  try {
    const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
    const parsed = parseModelsFromBatchExec(statusRes.body);
    models = parsed.models;

    if (parsed.statusCode === 1016 && models.length === 0) {
      throw new GeminiWebError(
        'Google session cookies are unauthenticated or expired (1016). Please update them in Cookie Admin.',
        401,
        'AUTH_ERROR',
      );
    }
    if (parsed.statusCode === 1060) {
      throw new GeminiWebError(
        'Gemini web access is not supported in this server location (1060).',
        403,
        'LOCATION_REJECTED',
      );
    }
  } catch (err) {
    if (err instanceof GeminiWebError) {
      throw err;
    }
    models = [];
  }

  const {
    selected,
    label: modelLabel,
    extendedThinking,
  } = selectTargetModel(models, params.requestedModel || 'gemini-auto', Boolean(params.extendedThinking));

  if (selected && !selected.isAvailable) {
    throw new GeminiWebError(
      `Model ${modelLabel} is unavailable for this Google session.`,
      403,
      'MODEL_UNAVAILABLE',
    );
  }

  let reqFileData: unknown[] | null = null;
  if (params.files.length > 0) {
    const uploadedUrls = await Promise.all(
      params.files.map((file) => uploadImageToGemini(ctx, file)),
    );
    reqFileData = uploadedUrls.map((url, idx) => [[url], params.files[idx].filename]);
  }

  let cid: string | null = null;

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
    const innerReqList: unknown[] = new Array(81).fill(null);
    innerReqList[0] = [params.prompt, 0, null, reqFileData, null, null, 0];
    innerReqList[1] = [ctx.language];
    innerReqList[2] = DEFAULT_METADATA;
    innerReqList[6] = [1];
    innerReqList[7] = 1; // STREAMING_FLAG_INDEX
    innerReqList[10] = 1;
    innerReqList[11] = 0;
    innerReqList[17] = [[0]];
    innerReqList[18] = 0;
    innerReqList[27] = 1;
    innerReqList[30] = [4];
    innerReqList[41] = [1];
    innerReqList[45] = 1; // TEMPORARY_CHAT_FLAG_INDEX
    innerReqList[53] = 0;
    innerReqList[59] = uuidUpper;
    innerReqList[61] = [];
    innerReqList[68] = 1;
    innerReqList[79] = selected ? selected.modelNumber : 1;
    innerReqList[80] = extendedThinking ? 2 : 1;

    const modelHeaders = selected
      ? buildModelHeader(selected, ctx.clientSessionId, extendedThinking)
      : {};
    const form = new URLSearchParams({
      at: ctx.accessToken,
      'f.req': JSON.stringify([null, JSON.stringify(innerReqList)]),
    }).toString();

    const genRes = await httpsRequestRaw(genUrl.toString(), {
      method: 'POST',
      jar: ctx.cookies,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8',
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'X-Same-Domain': '1',
        'x-goog-ext-525005358-jspb': `["${uuidUpper}",1]`,
        ...modelHeaders,
      },
      body: form,
      timeoutMs: 90_000,
    });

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
          `Usage limit exceeded for ${modelLabel} on this Google account (1037). Try Gemini Flash or Gemini Auto.`,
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
        finalThoughts = cleanGeminiResponseText(firstCandidate[37][0][0]);
      }
    }

    if (!finalText) {
      throw new GeminiWebError(
        'Gemini returned an empty response. Your cookies may need refreshing in Cookie Admin.',
        502,
        'EMPTY_RESPONSE',
      );
    }

    return {
      text: finalText,
      thoughts: finalThoughts,
      model: modelLabel,
      rotatedCookies: getRotatedCredentials(ctx, params.credentials),
    };
  } finally {
    if (cid) {
      await batchExecute(ctx, 'GzXR5e', JSON.stringify([cid])).catch(() => {});
    }
  }
}

export async function generateWithGeminiCookies(params: {
  credentials: CookieCredentialsInput;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
  extendedThinking?: boolean;
  jsonMode?: boolean;
  jsonSchema?: unknown;
  maxRetries?: number;
}): Promise<{
  text: string;
  thoughts: string;
  model: string;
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
        extendedThinking: params.extendedThinking,
      });
      const repairedJson = extractValidJsonString(repaired.text);
      if (repairedJson) {
        return {
          ...repaired,
          text: repairedJson,
          rotatedCookies: repaired.rotatedCookies || result.rotatedCookies,
        };
      }
    } catch {
      // Fall back to cleaned raw output if repair fails
    }
  }

  return result;
}
