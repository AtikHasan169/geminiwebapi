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

export interface UploadedImageInput {
  filename: string;
  mimeType: string;
  buffer: Buffer;
}

interface DiscoveredModel {
  modelId: string;
  modelName: string;
  displayName: string;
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
  clientSessionId: string;
  reqId: number;
}

interface HttpResponseData {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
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
          if (
            location &&
            [301, 302, 303, 307, 308].includes(statusCode) &&
            redirectsLeft > 0
          ) {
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

    // JavaScript strings are already indexed by UTF-16 code units, matching Google's length markers.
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
      // Ignore malformed trailing/incomplete chunk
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

function buildModelHeader(model: DiscoveredModel, clientSessionId: string): Record<string, string> {
  const tail = model.capacityField === 13 ? `null,${model.capacity}` : `${model.capacity}`;
  const headerArr = JSON.parse(
    `[1,null,null,null,${JSON.stringify(model.modelId)},null,null,0,[4,5,6,8],null,null,${tail},null,null,${model.modelNumber}]`,
  ) as unknown[];
  headerArr.push(1, clientSessionId);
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
      const modelNumber =
        typeof item[17] === 'number'
          ? item[17]
          : typeof item[9] === 'number'
            ? item[9]
            : 1;

      const aliases = new Set<string>([modelId.toLowerCase()]);
      const verMatch = /(\d+)(?:\.\d+)?/.exec(displayName);
      const majorVer = verMatch?.[1] || null;
      let primaryName = `gemini-${modelId}`;

      if (categoryName) {
        const slug = categoryName.toLowerCase().replace(/\s+/g, '-');
        aliases.add(categoryName.toLowerCase());
        aliases.add(slug);
        aliases.add(`gemini-${slug}`);
        if (majorVer) aliases.add(`gemini-${majorVer}-${slug}`);
        primaryName = `gemini-${slug}`;
      }
      if (displayName) {
        const dSlug = displayName.toLowerCase().replace(/\s+/g, '-');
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

function selectTargetModel(
  models: DiscoveredModel[],
  requestedModel: string,
): { selected: DiscoveredModel | null; label: string } {
  const req = (requestedModel || 'pro').trim().toLowerCase();
  if (!models.length) {
    return { selected: null, label: req === 'pro' || req === 'default' || !req ? 'gemini-pro' : req };
  }

  if (req === 'pro' || req === 'default' || !req) {
    const proModels = models
      .filter((m) => {
        const hay = `${m.modelName} ${m.displayName}`.toLowerCase();
        return hay.includes('pro') && !hay.includes('flash');
      })
      .sort((a, b) => b.displayName.localeCompare(a.displayName));
    if (proModels.length > 0) {
      return { selected: proModels[0], label: proModels[0].modelName };
    }
    return { selected: models[0], label: models[0].modelName };
  }

  const exact = models.find(
    (m) => m.modelName.toLowerCase() === req || m.aliases.includes(req),
  );
  if (exact) return { selected: exact, label: exact.modelName };

  const partial = models.find((m) =>
    `${m.modelName} ${m.displayName}`.toLowerCase().includes(req),
  );
  if (partial) return { selected: partial, label: partial.modelName };

  return { selected: null, label: req };
}

async function batchExecute(
  ctx: GeminiSessionContext,
  rpcid: string,
  payloadJsonStr: string,
): Promise<HttpResponseData> {
  const reqid = ctx.reqId;
  ctx.reqId += 100_000;

  const url = new URL('https://gemini.google.com/_/BardChatUi/data/batchexecute');
  url.searchParams.set('rpcids', rpcid);
  url.searchParams.set('hl', ctx.language);
  url.searchParams.set('_reqid', String(reqid));
  url.searchParams.set('rt', 'c');
  url.searchParams.set('source-path', '/app');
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

async function initSessionFromCookies(
  psid: string,
  psidts: string,
): Promise<GeminiSessionContext> {
  const jar = new Map<string, string>();
  jar.set('__Secure-1PSID', psid.trim());
  jar.set('__Secure-1PSIDTS', psidts.trim());

  const tryInit = async () =>
    httpsRequestRaw('https://gemini.google.com/app', {
      method: 'GET',
      jar,
      timeoutMs: 25_000,
    });

  let res = await tryInit();
  if (res.statusCode === 429) {
    throw new GeminiWebError(
      'Google temporarily rate-limited or blocked requests from this server IP (HTTP 429).',
      429,
      'RATE_LIMITED',
    );
  }

  let accessToken = extractRegexGroup(res.body, /"SNlM0e":\s*"(.*?)"/);
  if (!accessToken) {
    // Try rotating __Secure-1PSIDTS via accounts.google.com/RotateCookies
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

    // Preflight google.com to pick up consent/NID cookies just like gemini-webapi does
    await httpsRequestRaw('https://www.google.com', {
      method: 'GET',
      jar,
      timeoutMs: 15_000,
    }).catch(() => {});

    res = await tryInit();
    accessToken = extractRegexGroup(res.body, /"SNlM0e":\s*"(.*?)"/);
  }

  if (!accessToken) {
    throw new GeminiWebError(
      'Google session cookies are expired or invalid (SNlM0e token missing). Open Cookie Admin and save fresh __Secure-1PSID and __Secure-1PSIDTS cookies.',
      401,
      'AUTH_ERROR',
    );
  }

  return {
    cookies: jar,
    accessToken,
    buildLabel: extractRegexGroup(res.body, /"cfb2h":\s*"(.*?)"/),
    sessionId: extractRegexGroup(res.body, /"FdrFJe":\s*"(.*?)"/),
    language: extractRegexGroup(res.body, /"TuX5cc":\s*"(.*?)"/) || DEFAULT_LANGUAGE,
    pushId: extractRegexGroup(res.body, /"qKIAYe":\s*"(.*?)"/) || DEFAULT_PUSH_ID,
    clientSessionId: crypto.randomUUID().toUpperCase(),
    reqId: 10_000 + Math.floor(Math.random() * 89_999),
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

export async function generateWithGeminiCookies(params: {
  psid: string;
  psidts: string;
  prompt: string;
  files: UploadedImageInput[];
  requestedModel?: string;
}): Promise<{
  text: string;
  model: string;
  rotatedCookies?: { psid: string; psidts: string };
}> {
  const ctx = await initSessionFromCookies(params.psid, params.psidts);

  // Discover user account status + available models
  const statusRes = await batchExecute(ctx, 'otAQ7b', '[]');
  const { statusCode: accountStatus, models } = parseModelsFromBatchExec(statusRes.body);

  if (accountStatus === 1016) {
    throw new GeminiWebError(
      'Google session cookies are unauthenticated or expired (1016). Please update __Secure-1PSID and __Secure-1PSIDTS in Cookie Admin.',
      401,
      'AUTH_ERROR',
    );
  }
  if (accountStatus === 1060) {
    throw new GeminiWebError(
      'Gemini web access is not supported in this server location (1060).',
      403,
      'LOCATION_REJECTED',
    );
  }
  if (accountStatus !== null && accountStatus !== 1000) {
    throw new GeminiWebError(
      `Google account rejected web access (status ${accountStatus}). Check your Google account in Gemini web.`,
      403,
      'ACCOUNT_RESTRICTED',
    );
  }

  const { selected, label: modelLabel } = selectTargetModel(models, params.requestedModel || 'pro');
  if (selected && !selected.isAvailable) {
    throw new GeminiWebError(
      `Model ${modelLabel} is unavailable for this Google session.`,
      403,
      'MODEL_UNAVAILABLE',
    );
  }

  // Upload attached images (if any)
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
      'https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate',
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
    innerReqList[80] = 1;

    const modelHeaders = selected ? buildModelHeader(selected, ctx.clientSessionId) : {};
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
          `Usage limit exceeded for ${modelLabel} on this Google account (1037).`,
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

      candidateText = candidateText
        .replace(/https?:\/\/googleusercontent\.com\/(?:\w+\/)+\d+\n*/g, '')
        .trim();
      if (candidateText) {
        finalText = candidateText;
      }
    }

    if (!finalText) {
      throw new GeminiWebError(
        'Gemini returned an empty response. Your __Secure-1PSIDTS cookie may need refreshing in Cookie Admin.',
        502,
        'EMPTY_RESPONSE',
      );
    }

    const nextPsid = ctx.cookies.get('__Secure-1PSID') || params.psid;
    const nextPsidts = ctx.cookies.get('__Secure-1PSIDTS') || params.psidts;
    const rotatedCookies =
      nextPsid !== params.psid || nextPsidts !== params.psidts
        ? { psid: nextPsid, psidts: nextPsidts }
        : undefined;

    return { text: finalText, model: modelLabel, rotatedCookies };
  } finally {
    if (cid) {
      await batchExecute(ctx, 'GzXR5e', JSON.stringify([cid])).catch(() => {});
    }
  }
}
