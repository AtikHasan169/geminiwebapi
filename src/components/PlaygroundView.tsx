import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ImagePlus,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  Upload,
  WrapText,
  X,
} from 'lucide-react';
import { SyntaxCodeBlock } from './SyntaxCodeBlock.tsx';
import type {
  AuthStatus,
  HeaderRow,
  PlaygroundLaunchSpec,
  PresetKey,
  PublicModelInfo,
  ThinkingMode,
} from '../types.ts';

const THINKING_MODE_OPTIONS: Array<{
  id: ThinkingMode;
  label: string;
  shortLabel: string;
  budgetTokens: number;
}> = [
  { id: 'off', label: 'Off (Direct / No Thinking)', shortLabel: 'Off', budgetTokens: 0 },
  { id: 'auto', label: 'Auto (Model Default)', shortLabel: 'Auto', budgetTokens: -1 },
  { id: 'minimal', label: 'Minimal (1,024 tokens)', shortLabel: 'Minimal', budgetTokens: 1024 },
  { id: 'low', label: 'Low (4,096 tokens)', shortLabel: 'Low', budgetTokens: 4096 },
  { id: 'medium', label: 'Medium (8,192 tokens)', shortLabel: 'Medium', budgetTokens: 8192 },
  { id: 'high', label: 'High / Deep (24,576 tokens)', shortLabel: 'High', budgetTokens: 24576 },
];

export const DEFAULT_EXTRACTION_PROMPT = `Extract all visible text and structured fields from the provided image(s) into clean JSON.

Rules:
- Preserve exact Bengali and English names from printed fields (ignore handwritten signatures).
- Convert all ID numbers and dates to English digits (0-9), with spaces removed from ID numbers.
- Format all dates as DD-MM-YYYY.
- Return ONLY valid JSON with no markdown explanation.`;

interface StagedImage {
  id: string;
  file: File;
  previewUrl: string;
  name: string;
  mimeType: string;
  bytes: number;
  base64?: string;
}

interface HttpResponseState {
  status: number;
  statusText: string;
  durationMs: number;
  sizeBytes: number;
  headers: Array<[string, string]>;
  rawText: string;
  prettyText: string;
  isJson: boolean;
  isSse: boolean;
  sseCombinedText?: string;
  thoughtsText?: string;
  resolvedThinkingMode?: string;
}

interface HistoryEntry {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  preset: PresetKey;
  status: number;
  durationMs: number;
  timestamp: string;
  headers: HeaderRow[];
  rawBody: string;
}

const DEFAULT_MAX_TOTAL_BYTES = 20_000_000;
const DEFAULT_MAX_SINGLE_FILE_BYTES = 20_000_000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function formatByteCount(bytes: number): string {
  if (bytes >= 1_000_000) {
    const mb = bytes / 1_000_000;
    return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function resolveImageMimeType(file: File): string {
  const raw = (file.type || '').toLowerCase();
  if (raw === 'image/jpg') return 'image/jpeg';
  if (ALLOWED_MIME_TYPES.has(raw)) return raw;
  const lowerName = (file.name || '').toLowerCase();
  if (lowerName.endsWith('.png')) return 'image/png';
  if (lowerName.endsWith('.webp')) return 'image/webp';
  if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) return 'image/jpeg';
  return raw;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to encode image as base64.'));
    reader.readAsDataURL(blob);
  });
}

async function stageOriginalFile(
  file: File,
  maxSingleFileBytes: number,
  includeBase64: boolean,
): Promise<StagedImage> {
  const mimeType = resolveImageMimeType(file);
  if (!ALLOWED_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported file type (${mimeType || 'unknown'}). Use JPEG, PNG, or WEBP.`);
  }
  if (file.size > maxSingleFileBytes) {
    throw new Error(
      `"${file.name || 'image'}" (${formatByteCount(file.size)}) exceeds the ${formatByteCount(maxSingleFileBytes)} single-file limit.`,
    );
  }
  const base64 = includeBase64 ? await blobToBase64(file) : undefined;
  const fallbackExt = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
  return {
    id: crypto.randomUUID(),
    file,
    previewUrl: URL.createObjectURL(file),
    name: file.name || `image.${fallbackExt}`,
    mimeType,
    bytes: file.size,
    base64,
  };
}

interface JsonComposerSpec {
  model: string;
  thinkingMode: ThinkingMode;
  systemPrompt: string;
  userPrompt: string;
  jsonOutput: boolean;
  stream: boolean;
  images: StagedImage[];
}

function getDefaultPromptsForPreset(preset: PresetKey): {
  systemPrompt: string;
  userPrompt: string;
  jsonOutput: boolean;
} {
  if (preset === 'claude') {
    return {
      systemPrompt: 'Respond clearly in plain technical prose.',
      userPrompt: 'Explain why stateless single-turn chats prevent context bleed.',
      jsonOutput: false,
    };
  }
  if (preset === 'gemini') {
    return {
      systemPrompt: 'Respond strictly with valid JSON.',
      userPrompt: 'List 3 benefits of stateless gateway APIs in a JSON array named "benefits".',
      jsonOutput: true,
    };
  }
  return {
    systemPrompt: 'Be concise and accurate.',
    userPrompt: 'Return a JSON object with status="ok" and greeting="Hello".',
    jsonOutput: true,
  };
}

function buildProtocolJsonString(preset: PresetKey, spec: JsonComposerSpec): string {
  const { model, thinkingMode, systemPrompt, userPrompt, jsonOutput, stream, images } = spec;

  if (preset === 'openai') {
    const messages: Array<Record<string, unknown>> = [];
    if (systemPrompt.trim()) {
      messages.push({ role: 'system', content: systemPrompt });
    }
    if (images.length > 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: userPrompt },
          ...images.map((img) => ({
            type: 'image_url',
            image_url: { url: `data:${img.mimeType};base64,${img.base64 || ''}` },
          })),
        ],
      });
    } else {
      messages.push({ role: 'user', content: userPrompt });
    }

    const payload: Record<string, unknown> = {
      model,
      messages,
    };
    if (thinkingMode !== 'auto') {
      if (thinkingMode === 'off') {
        payload.thinking_mode = 'off';
      } else {
        payload.reasoning_effort = thinkingMode;
      }
    }
    if (jsonOutput) {
      payload.response_format = { type: 'json_object' };
    }
    payload.stream = stream;
    return JSON.stringify(payload, null, 2);
  }

  if (preset === 'claude') {
    const payload: Record<string, unknown> = {
      model,
      max_tokens: 4096,
    };
    if (systemPrompt.trim()) {
      payload.system = systemPrompt;
    }
    if (thinkingMode === 'off') {
      payload.thinking = { type: 'disabled' };
    } else if (thinkingMode !== 'auto') {
      const opt = THINKING_MODE_OPTIONS.find((o) => o.id === thinkingMode);
      payload.thinking = {
        type: 'enabled',
        budget_tokens: opt && opt.budgetTokens > 0 ? opt.budgetTokens : 8192,
      };
    }
    if (images.length > 0) {
      payload.messages = [
        {
          role: 'user',
          content: [
            ...images.map((img) => ({
              type: 'image',
              source: {
                type: 'base64',
                media_type: img.mimeType,
                data: img.base64 || '',
              },
            })),
            { type: 'text', text: userPrompt },
          ],
        },
      ];
    } else {
      payload.messages = [{ role: 'user', content: userPrompt }];
    }
    payload.stream = stream;
    return JSON.stringify(payload, null, 2);
  }

  if (preset === 'gemini') {
    const payload: Record<string, unknown> = {};
    if (systemPrompt.trim()) {
      payload.systemInstruction = {
        parts: [{ text: systemPrompt }],
      };
    }
    payload.contents = [
      {
        role: 'user',
        parts: [
          { text: userPrompt },
          ...images.map((img) => ({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64 || '',
            },
          })),
        ],
      },
    ];
    const generationConfig: Record<string, unknown> = {};
    if (jsonOutput) {
      generationConfig.responseMimeType = 'application/json';
    }
    if (thinkingMode === 'off') {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    } else if (thinkingMode !== 'auto') {
      const opt = THINKING_MODE_OPTIONS.find((o) => o.id === thinkingMode);
      generationConfig.thinkingConfig = {
        thinkingLevel: thinkingMode.toUpperCase(),
        thinkingBudget: opt && opt.budgetTokens > 0 ? opt.budgetTokens : 8192,
      };
    }
    if (Object.keys(generationConfig).length > 0) {
      payload.generationConfig = generationConfig;
    }
    return JSON.stringify(payload, null, 2);
  }

  return '';
}

function maskBase64InJsonPreview(rawJson: string): string {
  return rawJson
    .replace(
      /(data:image\/[a-zA-Z0-9.+-]+;base64,)([A-Za-z0-9+/=]{80,})/g,
      (_m, prefix: string, b64: string) =>
        `${prefix}${b64.slice(0, 28)}... [${Math.round((b64.length * 0.75) / 1024)} KB base64]`,
    )
    .replace(
      /(")([A-Za-z0-9+/=]{80,})(")/g,
      (_m, open: string, b64: string, close: string) =>
        `${open}${b64.slice(0, 28)}... [${Math.round((b64.length * 0.75) / 1024)} KB base64]${close}`,
    );
}

function buildPresetConfig(
  preset: PresetKey,
  modelId: string,
  thinkingMode: ThinkingMode,
  apiKey: string,
  images: StagedImage[] = [],
): {
  method: 'GET' | 'POST';
  path: string;
  bodyMode: 'multipart' | 'json' | 'none';
  headers: HeaderRow[];
  rawBody: string;
} {
  const keyVal = apiKey.trim() || 'YOUR_APP_PASSWORD';

  if (preset === 'multipart' || preset === 'fast-binary') {
    const isFast = preset === 'fast-binary';
    return {
      method: 'POST',
      path: isFast ? '/api/generate/fast' : '/api/generate',
      bodyMode: 'multipart',
      headers: [
        ...(isFast
          ? []
          : [{ id: crypto.randomUUID(), key: 'Content-Type', value: 'application/json', enabled: true }]),
        {
          id: crypto.randomUUID(),
          key: 'Authorization',
          value: `Bearer ${keyVal}`,
          enabled: Boolean(apiKey.trim()),
        },
      ],
      rawBody: '',
    };
  }

  const defaults = getDefaultPromptsForPreset(preset);

  if (preset === 'openai') {
    return {
      method: 'POST',
      path: '/v1/chat/completions',
      bodyMode: 'json',
      headers: [
        { id: crypto.randomUUID(), key: 'Content-Type', value: 'application/json', enabled: true },
        { id: crypto.randomUUID(), key: 'Authorization', value: `Bearer ${keyVal}`, enabled: true },
      ],
      rawBody: buildProtocolJsonString('openai', {
        model: modelId,
        thinkingMode,
        systemPrompt: defaults.systemPrompt,
        userPrompt: defaults.userPrompt,
        jsonOutput: defaults.jsonOutput,
        stream: false,
        images,
      }),
    };
  }

  if (preset === 'claude') {
    return {
      method: 'POST',
      path: '/v1/messages',
      bodyMode: 'json',
      headers: [
        { id: crypto.randomUUID(), key: 'Content-Type', value: 'application/json', enabled: true },
        { id: crypto.randomUUID(), key: 'x-api-key', value: keyVal, enabled: true },
        { id: crypto.randomUUID(), key: 'anthropic-version', value: '2023-06-01', enabled: true },
      ],
      rawBody: buildProtocolJsonString('claude', {
        model: modelId,
        thinkingMode,
        systemPrompt: defaults.systemPrompt,
        userPrompt: defaults.userPrompt,
        jsonOutput: defaults.jsonOutput,
        stream: false,
        images,
      }),
    };
  }

  if (preset === 'gemini') {
    return {
      method: 'POST',
      path: `/v1beta/models/${modelId}:generateContent`,
      bodyMode: 'json',
      headers: [
        { id: crypto.randomUUID(), key: 'Content-Type', value: 'application/json', enabled: true },
        { id: crypto.randomUUID(), key: 'x-goog-api-key', value: keyVal, enabled: true },
      ],
      rawBody: buildProtocolJsonString('gemini', {
        model: modelId,
        thinkingMode,
        systemPrompt: defaults.systemPrompt,
        userPrompt: defaults.userPrompt,
        jsonOutput: defaults.jsonOutput,
        stream: false,
        images,
      }),
    };
  }

  if (preset === 'models-openai') {
    return {
      method: 'GET',
      path: '/v1/models',
      bodyMode: 'none',
      headers: [
        { id: crypto.randomUUID(), key: 'Authorization', value: `Bearer ${keyVal}`, enabled: true },
      ],
      rawBody: '',
    };
  }

  if (preset === 'models-gateway') {
    return {
      method: 'GET',
      path: '/api/models',
      bodyMode: 'none',
      headers: [],
      rawBody: '',
    };
  }

  return {
    method: 'GET',
    path: '/api/health',
    bodyMode: 'none',
    headers: [],
    rawBody: '',
  };
}

function extractSseCombinedText(rawText: string): {
  combinedText?: string;
  thoughtsText?: string;
} {
  const parts: string[] = [];
  const thoughts: string[] = [];
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      // OpenAI delta
      const choices = parsed.choices as
        | Array<{ delta?: { content?: string; reasoning_content?: string } }>
        | undefined;
      if (choices?.[0]?.delta?.reasoning_content) {
        thoughts.push(choices[0].delta.reasoning_content);
      }
      if (choices?.[0]?.delta?.content) parts.push(choices[0].delta.content);
      // Claude delta
      const delta = parsed.delta as { type?: string; text?: string; thinking?: string } | undefined;
      if (delta?.type === 'thinking_delta' && delta.thinking) {
        thoughts.push(delta.thinking);
      }
      if (delta?.type === 'text_delta' && delta.text) parts.push(delta.text);
      // Gemini candidate
      const candidates = parsed.candidates as
        | Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
        | undefined;
      const candParts = candidates?.[0]?.content?.parts || [];
      for (const p of candParts) {
        if (p?.thought && p.text) {
          thoughts.push(p.text);
        } else if (p?.text) {
          parts.push(p.text);
        }
      }
    } catch {
      // Ignore partial frame
    }
  }
  return {
    combinedText: parts.length > 0 ? parts.join('') : undefined,
    thoughtsText: thoughts.length > 0 ? thoughts.join('') : undefined,
  };
}

function extractThoughtsFromJsonObject(parsed: Record<string, unknown>): {
  thoughtsText?: string;
  resolvedThinkingMode?: string;
} {
  let thoughtsText: string | undefined;
  let resolvedThinkingMode: string | undefined;

  if (typeof parsed.thinking_mode === 'string' && parsed.thinking_mode.trim()) {
    resolvedThinkingMode = parsed.thinking_mode.trim();
  }
  if (typeof parsed.thoughts === 'string' && parsed.thoughts.trim()) {
    thoughtsText = parsed.thoughts.trim();
  }

  // OpenAI choices[0].message.reasoning_content
  const choices = parsed.choices as
    | Array<{ message?: { reasoning_content?: string } }>
    | undefined;
  if (!thoughtsText && choices?.[0]?.message?.reasoning_content) {
    thoughtsText = choices[0].message.reasoning_content.trim();
  }

  // Claude content blocks with type === 'thinking'
  if (!thoughtsText && Array.isArray(parsed.content)) {
    const tBlocks = (parsed.content as Array<{ type?: string; thinking?: string }>)
      .filter((b) => b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim())
      .map((b) => b.thinking!.trim());
    if (tBlocks.length > 0) {
      thoughtsText = tBlocks.join('\n\n');
    }
  }

  // Gemini candidates[0].content.parts with thought === true
  if (!thoughtsText && Array.isArray(parsed.candidates)) {
    const firstCand = (
      parsed.candidates as Array<{
        content?: { parts?: Array<{ text?: string; thought?: boolean }> };
      }>
    )[0];
    const tParts = (firstCand?.content?.parts || [])
      .filter((p) => p?.thought && typeof p.text === 'string' && p.text.trim())
      .map((p) => p.text!.trim());
    if (tParts.length > 0) {
      thoughtsText = tParts.join('\n\n');
    }
  }

  return { thoughtsText, resolvedThinkingMode };
}

const PRESET_LABELS: Array<{ id: PresetKey; label: string }> = [
  { id: 'fast-binary', label: 'Fast Binary (/api/generate/fast)' },
  { id: 'multipart', label: 'Gateway (/api/generate)' },
  { id: 'openai', label: 'OpenAI JSON' },
  { id: 'claude', label: 'Claude JSON' },
  { id: 'gemini', label: 'Gemini Native' },
  { id: 'models-gateway', label: 'Models API' },
  { id: 'models-openai', label: 'OpenAI Models' },
  { id: 'health', label: 'Health' },
];

interface PlaygroundViewProps {
  authState: AuthStatus;
  adminToken?: string | null;
  models: PublicModelInfo[];
  liveDiscovered: boolean;
  loadingModels: boolean;
  onRefreshModels: () => void;
  onUsageUpdated?: () => void;
  launchSpec: PlaygroundLaunchSpec | null;
  clearSignal: number;
  apiKeyInput: string;
  onApiKeyChange: (val: string) => void;
}

export function PlaygroundView({
  authState,
  adminToken,
  models,
  liveDiscovered,
  loadingModels,
  onRefreshModels,
  onUsageUpdated,
  launchSpec,
  clearSignal,
  apiKeyInput,
  onApiKeyChange,
}: PlaygroundViewProps) {
  const [preset, setPreset] = useState<PresetKey>('fast-binary');
  const [method, setMethod] = useState<'GET' | 'POST'>('POST');
  const [path, setPath] = useState('/api/generate/fast');
  const [bodyMode, setBodyMode] = useState<'multipart' | 'json' | 'none'>('multipart');
  const [headers, setHeaders] = useState<HeaderRow[]>(() =>
    buildPresetConfig('fast-binary', 'gemini-auto', 'off', '').headers,
  );

  // Gateway fast-binary defaults to direct WebP multipart stream (zero Base64 overhead) with optional Base64 JSON toggle
  const [generateWireMode, setGenerateWireMode] = useState<'base64-json' | 'multipart-form'>('multipart-form');
  const [base64Format, setBase64Format] = useState<'data-uri' | 'raw'>('data-uri');
  const [selectedModel, setSelectedModel] = useState(
    () => models.find((m) => m.id === 'gemini-auto')?.id || models[0]?.id || 'gemini-auto',
  );
  const [thinkingMode, setThinkingMode] = useState<ThinkingMode>('off');
  const [jsonMode, setJsonMode] = useState(false);
  const [temporaryChat, setTemporaryChat] = useState(true);
  const [prompt, setPrompt] = useState(DEFAULT_EXTRACTION_PROMPT);
  const [images, setImages] = useState<StagedImage[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [maxUploadBytes, setMaxUploadBytes] = useState(DEFAULT_MAX_TOTAL_BYTES);
  const [maxSingleFileBytes, setMaxSingleFileBytes] = useState(DEFAULT_MAX_SINGLE_FILE_BYTES);

  // JSON Body & Synchronized Visual Composer fields
  const [rawBody, setRawBody] = useState('');
  const [streamSse, setStreamSse] = useState(false);
  const [jsonEditorMode, setJsonEditorMode] = useState<'visual' | 'raw'>('visual');
  const [jsonSystemPrompt, setJsonSystemPrompt] = useState('Be concise and accurate.');
  const [jsonUserPrompt, setJsonUserPrompt] = useState(
    'Return a JSON object with status="ok" and greeting="Hello".',
  );
  const [jsonOutputMode, setJsonOutputMode] = useState(true);

  // Workbench Tabs & Snippets
  const [reqTab, setReqTab] = useState<'body' | 'headers' | 'snippet' | 'history'>('body');
  const [snippetLang, setSnippetLang] = useState<'curl' | 'python' | 'node'>('curl');
  const [respTab, setRespTab] = useState<'pretty' | 'raw' | 'headers'>('pretty');
  const [wrapLines, setWrapLines] = useState(true);
  const [showThoughtsTrace, setShowThoughtsTrace] = useState(true);

  // Execution & Response state
  const [running, setRunning] = useState(false);
  const [clientError, setClientError] = useState('');
  const [response, setResponse] = useState<HttpResponseState | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const jsonImageInputRef = useRef<HTMLInputElement | null>(null);

  // Fetch active server upload limits (20 MB on Railway/Node vs 4.5 MB on Vercel)
  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { maxUploadBytes?: number; maxSingleFileBytes?: number } | null) => {
        if (!active || !data) return;
        if (typeof data.maxUploadBytes === 'number' && data.maxUploadBytes > 0) {
          setMaxUploadBytes(data.maxUploadBytes);
        }
        if (typeof data.maxSingleFileBytes === 'number' && data.maxSingleFileBytes > 0) {
          setMaxSingleFileBytes(data.maxSingleFileBytes);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Keep selectedModel synced if current selection is not in models list
  useEffect(() => {
    if (models.length > 0 && !models.some((m) => m.id === selectedModel)) {
      setSelectedModel(models.find((m) => m.id === 'gemini-auto')?.id || models[0].id);
    }
  }, [models, selectedModel]);

  const applyPreset = useCallback(
    (nextPreset: PresetKey, modelOverride?: string, thinkingOverride?: ThinkingMode) => {
      const fallbackId = models.find((m) => m.id === 'gemini-auto')?.id || models[0]?.id || 'gemini-auto';
      const targetModel =
        modelOverride ||
        (nextPreset === 'fast-binary' ? 'gemini-auto' : selectedModel || fallbackId);
      const targetThinking: ThinkingMode =
        thinkingOverride || (nextPreset === 'fast-binary' ? 'off' : thinkingMode);
      const defaults = getDefaultPromptsForPreset(nextPreset);
      const cfg = buildPresetConfig(nextPreset, targetModel, targetThinking, apiKeyInput, images);
      setPreset(nextPreset);
      setMethod(cfg.method);
      setPath(cfg.path);
      setBodyMode(cfg.bodyMode);
      setHeaders(cfg.headers);
      setRawBody(cfg.rawBody);
      setJsonSystemPrompt(defaults.systemPrompt);
      setJsonUserPrompt(defaults.userPrompt);
      setJsonOutputMode(defaults.jsonOutput);
      setStreamSse(false);
      setClientError('');
      if (nextPreset === 'fast-binary') {
        setGenerateWireMode('multipart-form');
        setSelectedModel(modelOverride || 'gemini-auto');
        setThinkingMode('off');
        setJsonMode(false);
      } else if (nextPreset === 'multipart') {
        setGenerateWireMode('base64-json');
        if (modelOverride) setSelectedModel(modelOverride);
        if (thinkingOverride) setThinkingMode(thinkingOverride);
      } else {
        if (modelOverride) setSelectedModel(modelOverride);
        if (thinkingOverride) setThinkingMode(thinkingOverride);
      }
      if (cfg.bodyMode === 'none') {
        setReqTab('headers');
      } else {
        setReqTab('body');
      }
    },
    [apiKeyInput, selectedModel, thinkingMode, images, models],
  );

  useEffect(() => {
    if (!launchSpec) return;
    applyPreset(launchSpec.preset, launchSpec.model, launchSpec.thinkingMode);
  }, [launchSpec, applyPreset]);

  useEffect(() => {
    if (clearSignal === 0) return;
    setImages((prev) => {
      prev.forEach((img) => URL.revokeObjectURL(img.previewUrl));
      return [];
    });
    setPrompt(DEFAULT_EXTRACTION_PROMPT);
    setResponse(null);
    setClientError('');
  }, [clearSignal]);

  // Keep auth header synced when apiKeyInput updates
  function handleApiKeyUpdate(nextVal: string) {
    onApiKeyChange(nextVal);
    const trimmed = nextVal.trim();
    setHeaders((prev) =>
      prev.map((row) => {
        const lower = row.key.trim().toLowerCase();
        if (lower === 'authorization') {
          return {
            ...row,
            value: `Bearer ${trimmed || 'YOUR_APP_PASSWORD'}`,
            enabled: bodyMode === 'multipart' ? Boolean(trimmed) : row.enabled,
          };
        }
        if (lower === 'x-api-key' || lower === 'x-goog-api-key') {
          return {
            ...row,
            value: trimmed || 'YOUR_APP_PASSWORD',
            enabled: true,
          };
        }
        return row;
      }),
    );
  }

  function syncJsonBodyFromVisual(overrides?: Partial<JsonComposerSpec>) {
    if (bodyMode !== 'json') return;
    const nextJson = buildProtocolJsonString(preset, {
      model: overrides?.model ?? selectedModel,
      thinkingMode: overrides?.thinkingMode ?? thinkingMode,
      systemPrompt: overrides?.systemPrompt ?? jsonSystemPrompt,
      userPrompt: overrides?.userPrompt ?? jsonUserPrompt,
      jsonOutput: overrides?.jsonOutput ?? jsonOutputMode,
      stream: overrides?.stream ?? streamSse,
      images: overrides?.images ?? images,
    });
    if (nextJson) {
      setRawBody(nextJson);
    }
  }

  function handleRawJsonEdit(nextRaw: string) {
    setRawBody(nextRaw);
    try {
      const parsed = JSON.parse(nextRaw) as Record<string, unknown>;
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        setSelectedModel(parsed.model.trim());
      }
      if (typeof parsed.stream === 'boolean') {
        setStreamSse(parsed.stream);
      }
      if (preset === 'openai') {
        const msgs = Array.isArray(parsed.messages)
          ? (parsed.messages as Array<Record<string, unknown>>)
          : [];
        const sysMsg = msgs.find((m) => m.role === 'system');
        if (sysMsg && typeof sysMsg.content === 'string') {
          setJsonSystemPrompt(sysMsg.content);
        }
        const userMsg = msgs.find((m) => m.role === 'user');
        if (userMsg) {
          if (typeof userMsg.content === 'string') {
            setJsonUserPrompt(userMsg.content);
          } else if (Array.isArray(userMsg.content)) {
            const textPart = (userMsg.content as Array<Record<string, unknown>>).find(
              (p) => p.type === 'text' && typeof p.text === 'string',
            );
            if (textPart && typeof textPart.text === 'string') {
              setJsonUserPrompt(textPart.text);
            }
          }
        }
        setJsonOutputMode(Boolean(parsed.response_format));
      } else if (preset === 'claude') {
        if (typeof parsed.system === 'string') {
          setJsonSystemPrompt(parsed.system);
        }
        const msgs = Array.isArray(parsed.messages)
          ? (parsed.messages as Array<Record<string, unknown>>)
          : [];
        const userMsg = msgs.find((m) => m.role === 'user');
        if (userMsg) {
          if (typeof userMsg.content === 'string') {
            setJsonUserPrompt(userMsg.content);
          } else if (Array.isArray(userMsg.content)) {
            const textPart = (userMsg.content as Array<Record<string, unknown>>).find(
              (p) => p.type === 'text' && typeof p.text === 'string',
            );
            if (textPart && typeof textPart.text === 'string') {
              setJsonUserPrompt(textPart.text);
            }
          }
        }
      } else if (preset === 'gemini') {
        const sysInst = parsed.systemInstruction as { parts?: Array<{ text?: string }> } | undefined;
        if (sysInst?.parts?.[0]?.text !== undefined) {
          setJsonSystemPrompt(sysInst.parts[0].text);
        }
        const contents = Array.isArray(parsed.contents)
          ? (parsed.contents as Array<{ parts?: Array<{ text?: string }> }>)
          : [];
        const firstText = contents[0]?.parts?.find((p) => typeof p.text === 'string')?.text;
        if (firstText !== undefined) {
          setJsonUserPrompt(firstText);
        }
        const genCfg = parsed.generationConfig as { responseMimeType?: string } | undefined;
        setJsonOutputMode(genCfg?.responseMimeType === 'application/json');
      }
    } catch {
      // Allow mid-edit invalid JSON without overwriting visual state
    }
  }

  // Sync model dropdown with JSON body or Gemini URL
  function handleModelChange(nextModel: string) {
    setSelectedModel(nextModel);
    if (preset === 'gemini') {
      setPath((prev) => {
        const idx = prev.lastIndexOf(':');
        const action = idx >= 0 ? prev.slice(idx) : ':generateContent';
        return `/v1beta/models/${nextModel}${action}`;
      });
    } else if (bodyMode === 'json') {
      syncJsonBodyFromVisual({ model: nextModel });
    }
  }

  function handleStreamToggle(enabled: boolean) {
    setStreamSse(enabled);
    if (preset === 'gemini') {
      setPath((prev) => {
        const base = prev.includes(':') ? prev.slice(0, prev.lastIndexOf(':')) : `/v1beta/models/${selectedModel}`;
        return `${base}:${enabled ? 'streamGenerateContent' : 'generateContent'}`;
      });
    } else if (bodyMode === 'json') {
      syncJsonBodyFromVisual({ stream: enabled });
    }
  }

  // Support Ctrl+V image paste in both Multipart and JSON modes
  useEffect(() => {
    function handlePaste(e: ClipboardEvent) {
      if (bodyMode === 'none') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const pasted: File[] = [];
      for (const item of Array.from(items)) {
        if (item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) pasted.push(f);
        }
      }
      if (pasted.length > 0) {
        void addFiles(pasted);
      }
    }
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  });

  const needsBase64 =
    bodyMode === 'json' || (bodyMode === 'multipart' && generateWireMode === 'base64-json');

  const ensureBase64ForImages = useCallback(async (list: StagedImage[]): Promise<StagedImage[]> => {
    if (!list.some((img) => !img.base64)) return list;
    const hydrated = await Promise.all(
      list.map(async (img) =>
        img.base64 ? img : { ...img, base64: await blobToBase64(img.file) },
      ),
    );
    setImages((prev) =>
      prev.map((item) => {
        const match = hydrated.find((h) => h.id === item.id);
        return match?.base64 ? { ...item, base64: match.base64 } : item;
      }),
    );
    return hydrated;
  }, []);

  // Lazily compute Base64 only when user switches into Base64 JSON or JSON protocol modes
  useEffect(() => {
    if (!needsBase64 || !images.some((img) => !img.base64)) return;
    let cancelled = false;
    void ensureBase64ForImages(images).then((hydrated) => {
      if (cancelled) return;
      if (bodyMode === 'json') {
        const nextJson = buildProtocolJsonString(preset, {
          model: selectedModel,
          thinkingMode,
          systemPrompt: jsonSystemPrompt,
          userPrompt: jsonUserPrompt,
          jsonOutput: jsonOutputMode,
          stream: streamSse,
          images: hydrated,
        });
        if (nextJson) setRawBody(nextJson);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    needsBase64,
    images,
    bodyMode,
    preset,
    selectedModel,
    thinkingMode,
    jsonSystemPrompt,
    jsonUserPrompt,
    jsonOutputMode,
    streamSse,
    ensureBase64ForImages,
  ]);

  async function addFiles(fileList: FileList | File[]) {
    setClientError('');
    const nextBatch: StagedImage[] = [];
    for (const file of Array.from(fileList)) {
      try {
        nextBatch.push(await stageOriginalFile(file, maxSingleFileBytes, needsBase64));
      } catch (err) {
        setClientError((err as Error).message || 'Failed to read image.');
      }
    }
    if (nextBatch.length > 0) {
      const merged = [...images, ...nextBatch];
      setImages(merged);
      if (bodyMode === 'json') {
        syncJsonBodyFromVisual({ images: merged });
      }
    }
  }

  async function injectImageIntoJsonPayload(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    await addFiles(fileList);
  }

  function removeImage(id: string) {
    const target = images.find((i) => i.id === id);
    if (target) URL.revokeObjectURL(target.previewUrl);
    const remaining = images.filter((i) => i.id !== id);
    setImages(remaining);
    if (bodyMode === 'json') {
      syncJsonBodyFromVisual({ images: remaining });
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      void addFiles(e.dataTransfer.files);
    }
  }

  function formatJsonBody() {
    setClientError('');
    try {
      const parsed = JSON.parse(rawBody);
      setRawBody(JSON.stringify(parsed, null, 2));
    } catch (err) {
      setClientError(`Invalid JSON syntax: ${(err as Error).message}`);
    }
  }

  const totalBytes = images.reduce((sum, img) => sum + img.bytes, 0);
  const estimatedBase64Bytes = images.reduce(
    (sum, img) => sum + (img.base64 ? img.base64.length : Math.ceil((img.bytes * 4) / 3)),
    0,
  );

  const buildGenerateJsonPayload = useCallback(
    (imgList: StagedImage[]) => {
      const payload: Record<string, unknown> = {
        prompt: prompt.trim(),
        model: selectedModel,
        thinking_mode: thinkingMode,
        thinking: thinkingMode !== 'off' && thinkingMode !== 'auto',
        json_mode: jsonMode,
        temporary: temporaryChat,
      };
      if (imgList.length > 0) {
        payload.images = imgList.map((img) => {
          const b64 = img.base64 || '';
          return base64Format === 'data-uri' ? `data:${img.mimeType};base64,${b64}` : b64;
        });
      }
      return JSON.stringify(payload, null, 2);
    },
    [prompt, selectedModel, thinkingMode, jsonMode, temporaryChat, base64Format],
  );

  const generateJsonPayload = useMemo(
    () => buildGenerateJsonPayload(images),
    [buildGenerateJsonPayload, images],
  );

  async function handleSendRequest() {
    if (running) return;
    setClientError('');

    if (bodyMode === 'multipart') {
      if (!prompt.trim()) {
        setClientError('Prompt cannot be empty.');
        return;
      }
      if (totalBytes > maxUploadBytes) {
        setClientError(`Total image payload exceeds ${formatByteCount(maxUploadBytes)} limit.`);
        return;
      }
    }

    if (bodyMode === 'json' && method !== 'GET' && rawBody.trim()) {
      try {
        JSON.parse(rawBody);
      } catch (err) {
        setClientError(`Fix JSON syntax before sending: ${(err as Error).message}`);
        return;
      }
    }

    const requestHeaders: Record<string, string> = {};
    for (const row of headers) {
      if (!row.enabled || !row.key.trim()) continue;
      const lower = row.key.trim().toLowerCase();
      if (bodyMode === 'multipart' && generateWireMode === 'multipart-form' && lower === 'content-type') continue;
      requestHeaders[row.key.trim()] = row.value;
    }

    if (adminToken && !requestHeaders['X-Admin-Token']) {
      requestHeaders['X-Admin-Token'] = adminToken;
    }
    if (
      authState.authRequired &&
      !authState.authenticated &&
      apiKeyInput.trim() &&
      !requestHeaders.Authorization &&
      !requestHeaders['X-API-Key'] &&
      !requestHeaders['x-api-key'] &&
      !requestHeaders['x-goog-api-key']
    ) {
      requestHeaders['X-API-Key'] = apiKeyInput.trim();
    }

    let fetchBody: FormData | string | undefined;
    if (method !== 'GET') {
      if (bodyMode === 'multipart') {
        if (generateWireMode === 'base64-json') {
          const readyImages = await ensureBase64ForImages(images);
          requestHeaders['Content-Type'] = 'application/json';
          fetchBody = buildGenerateJsonPayload(readyImages);
        } else {
          const form = new FormData();
          form.append('prompt', prompt.trim());
          form.append('model', selectedModel);
          form.append('thinking_mode', thinkingMode);
          form.append('thinking', thinkingMode !== 'off' && thinkingMode !== 'auto' ? 'true' : 'false');
          form.append('json_mode', jsonMode ? 'true' : 'false');
          form.append('temporary', temporaryChat ? 'true' : 'false');
          images.forEach((img) => {
            form.append('files', img.file, img.name);
          });
          fetchBody = form;
        }
      } else if (bodyMode === 'json') {
        if (images.some((img) => !img.base64)) {
          const readyImages = await ensureBase64ForImages(images);
          fetchBody =
            buildProtocolJsonString(preset, {
              model: selectedModel,
              thinkingMode,
              systemPrompt: jsonSystemPrompt,
              userPrompt: jsonUserPrompt,
              jsonOutput: jsonOutputMode,
              stream: streamSse,
              images: readyImages,
            }) || rawBody;
        } else {
          fetchBody = rawBody;
        }
      }
    }

    setRunning(true);
    const startedAt = performance.now();

    try {
      const targetPath = path.startsWith('/') ? path : `/${path}`;
      const res = await fetch(targetPath, {
        method,
        headers: requestHeaders,
        body: fetchBody,
      });
      const rawText = await res.text();
      const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
      const sizeBytes = new Blob([rawText]).size;
      const respHeaders: Array<[string, string]> = [];
      res.headers.forEach((val, key) => {
        respHeaders.push([key, val]);
      });

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const isSse = contentType.includes('text/event-stream') || rawText.startsWith('data:') || rawText.startsWith('event:');

      let prettyText = rawText;
      let isJson = false;
      let sseCombinedText: string | undefined;
      let thoughtsText: string | undefined;
      let resolvedThinkingMode: string | undefined;

      if (isSse) {
        const sseExtracted = extractSseCombinedText(rawText);
        sseCombinedText = sseExtracted.combinedText;
        thoughtsText = sseExtracted.thoughtsText;
      } else {
        try {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          prettyText = JSON.stringify(parsed, null, 2);
          isJson = true;
          if (parsed && typeof parsed === 'object') {
            const extracted = extractThoughtsFromJsonObject(parsed);
            thoughtsText = extracted.thoughtsText;
            resolvedThinkingMode = extracted.resolvedThinkingMode;
          }
        } catch {
          prettyText = rawText;
        }
      }

      setResponse({
        status: res.status,
        statusText: res.statusText || (res.ok ? 'OK' : 'Error'),
        durationMs,
        sizeBytes,
        headers: respHeaders,
        rawText,
        prettyText,
        isJson,
        isSse,
        sseCombinedText,
        thoughtsText,
        resolvedThinkingMode,
      });

      onUsageUpdated?.();

      setHistory((prev) => [
        {
          id: crypto.randomUUID(),
          method,
          path: targetPath,
          preset,
          status: res.status,
          durationMs,
          timestamp: new Date().toLocaleTimeString(),
          headers: headers.map((h) => ({ ...h })),
          rawBody,
        },
        ...prev.slice(0, 14),
      ]);
    } catch (err) {
      const msg = (err as Error).message || 'Network request failed.';
      setClientError(
        msg === 'Failed to fetch'
          ? `Could not reach ${path}. Verify the server is running.`
          : msg,
      );
    } finally {
      setRunning(false);
    }
  }

  const sendRequestRef = useRef(handleSendRequest);
  sendRequestRef.current = handleSendRequest;

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        void sendRequestRef.current();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const jsonValidation = useMemo(() => {
    const lines = rawBody ? rawBody.split('\n').length : 0;
    if (bodyMode !== 'json') {
      return { valid: true, lineCount: lines, error: '' };
    }
    if (!rawBody.trim()) {
      return { valid: false, lineCount: lines, error: 'Request body is empty.' };
    }
    try {
      JSON.parse(rawBody);
      return { valid: true, lineCount: lines, error: '' };
    } catch (err) {
      return {
        valid: false,
        lineCount: lines,
        error: (err as Error).message || 'Invalid JSON syntax.',
      };
    }
  }, [bodyMode, rawBody]);

  const generatedSnippet = useMemo(() => {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-host.example.com';
    const targetUrl = `${origin}${path.startsWith('/') ? path : `/${path}`}`;
    const activeHeaders = headers.filter((h) => h.enabled && h.key.trim());

    if (snippetLang === 'curl') {
      const headerLines = activeHeaders
        .filter(
          (h) =>
            !(bodyMode === 'multipart' && generateWireMode === 'multipart-form' && h.key.toLowerCase() === 'content-type'),
        )
        .map((h) => `  -H "${h.key}: ${h.value}"`);
      if (method === 'GET' || bodyMode === 'none') {
        return [`curl -X ${method} "${targetUrl}"`, ...headerLines].join(' \\\n');
      }
      if (bodyMode === 'multipart') {
        if (generateWireMode === 'base64-json') {
          const maskedPayload = maskBase64InJsonPreview(generateJsonPayload);
          return [
            `curl -X POST "${targetUrl}"`,
            ...headerLines,
            `  -d '${maskedPayload.replace(/'/g, "'\\''")}'`,
          ].join(' \\\n');
        }
        const lines = [
          `curl -X POST "${targetUrl}"`,
          ...headerLines,
          `  -F "model=${selectedModel}"`,
          `  -F "thinking_mode=${thinkingMode}"`,
          `  -F "json_mode=${jsonMode}"`,
          `  -F "temporary=${temporaryChat}"`,
          `  -F "prompt=${prompt.slice(0, 120).replace(/"/g, '\\"')}${prompt.length > 120 ? '...' : ''}"`,
        ];
        if (images.length > 0) lines.push(`  -F "files=@photo.jpg"`);
        return lines.join(' \\\n');
      }
      return [
        `curl -X ${method} "${targetUrl}"`,
        ...headerLines,
        `  -d '${maskBase64InJsonPreview(rawBody).replace(/'/g, "'\\''")}'`,
      ].join(' \\\n');
    }

    if (snippetLang === 'python') {
      const hdrObj = Object.fromEntries(
        activeHeaders
          .filter(
            (h) =>
              !(bodyMode === 'multipart' && generateWireMode === 'multipart-form' && h.key.toLowerCase() === 'content-type'),
          )
          .map((h) => [h.key, h.value]),
      );
      if (method === 'GET' || bodyMode === 'none') {
        return `import requests\n\nresp = requests.get(\n    "${targetUrl}",\n    headers=${JSON.stringify(hdrObj, null, 4)},\n    timeout=30,\n)\nprint(resp.status_code, resp.json())`;
      }
      if (bodyMode === 'multipart') {
        if (generateWireMode === 'base64-json') {
          const b64Expr =
            base64Format === 'data-uri'
              ? `f"data:image/jpeg;base64,{base64.b64encode(open('image.jpg', 'rb').read()).decode('utf-8')}"`
              : `base64.b64encode(open("image.jpg", "rb").read()).decode("utf-8")`;
          return `import base64\nimport requests\n\nimage_b64 = ${b64Expr}\n\nresp = requests.post(\n    "${targetUrl}",\n    headers=${JSON.stringify(hdrObj, null, 4)},\n    json={\n        "model": "${selectedModel}",\n        "thinking_mode": "${thinkingMode}",\n        "json_mode": ${jsonMode ? 'True' : 'False'},\n        "temporary": ${temporaryChat ? 'True' : 'False'},\n        "prompt": ${JSON.stringify(prompt)},\n        "images": [image_b64],\n    },\n    timeout=90,\n)\nresp.raise_for_status()\nprint(resp.json())`;
        }
        return `import requests\n\nresp = requests.post(\n    "${targetUrl}",\n    headers=${JSON.stringify(hdrObj, null, 4)},\n    data={\n        "model": "${selectedModel}",\n        "thinking_mode": "${thinkingMode}",\n        "json_mode": "${jsonMode}",\n        "temporary": "${temporaryChat ? 'true' : 'false'}",\n        "prompt": ${JSON.stringify(prompt)},\n    },\n    files=[("files", ("image.jpg", open("image.jpg", "rb"), "image/jpeg"))],\n    timeout=90,\n)\nresp.raise_for_status()\nprint(resp.json())`;
      }
      return `import requests\n\npayload = ${maskBase64InJsonPreview(rawBody || '{}')}\nresp = requests.post(\n    "${targetUrl}",\n    headers=${JSON.stringify(hdrObj, null, 4)},\n    json=payload,\n    timeout=90,\n)\nprint(resp.status_code)\nprint(resp.text)`;
    }

    const hdrObj = Object.fromEntries(
      activeHeaders
        .filter(
          (h) =>
            !(bodyMode === 'multipart' && generateWireMode === 'multipart-form' && h.key.toLowerCase() === 'content-type'),
        )
        .map((h) => [h.key, h.value]),
    );
    if (method === 'GET' || bodyMode === 'none') {
      return `const res = await fetch("${targetUrl}", {\n  headers: ${JSON.stringify(hdrObj, null, 2)},\n});\nconsole.log(res.status, await res.json());`;
    }
    if (bodyMode === 'multipart') {
      if (generateWireMode === 'base64-json') {
        return `import fs from "node:fs";\n\nconst base64Image = ${
          base64Format === 'data-uri'
            ? '`data:image/jpeg;base64,${fs.readFileSync("image.jpg").toString("base64")}`'
            : 'fs.readFileSync("image.jpg").toString("base64")'
        };\n\nconst res = await fetch("${targetUrl}", {\n  method: "POST",\n  headers: ${JSON.stringify(
          hdrObj,
          null,
          2,
        )},\n  body: JSON.stringify({\n    model: "${selectedModel}",\n    thinking_mode: "${thinkingMode}",\n    json_mode: ${jsonMode},\n    temporary: ${temporaryChat},\n    prompt: ${JSON.stringify(
          prompt,
        )},\n    images: [base64Image],\n  }),\n});\nconsole.log(await res.json());`;
      }
      return `const form = new FormData();\nform.append("model", "${selectedModel}");\nform.append("thinking_mode", "${thinkingMode}");\nform.append("json_mode", "${jsonMode}");\nform.append("temporary", "${temporaryChat}");\nform.append("prompt", ${JSON.stringify(prompt)});\n\nconst res = await fetch("${targetUrl}", {\n  method: "POST",\n  headers: ${JSON.stringify(hdrObj, null, 2)},\n  body: form,\n});\nconsole.log(await res.json());`;
    }
    return `const res = await fetch("${targetUrl}", {\n  method: "${method}",\n  headers: ${JSON.stringify(hdrObj, null, 2)},\n  body: JSON.stringify(${maskBase64InJsonPreview(rawBody || '{}')}),\n});\nconsole.log(res.status, await res.text());`;
  }, [
    snippetLang,
    method,
    path,
    headers,
    bodyMode,
    rawBody,
    selectedModel,
    thinkingMode,
    jsonMode,
    temporaryChat,
    prompt,
    images.length,
    generateWireMode,
    base64Format,
    generateJsonPayload,
  ]);

  async function copyText(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1400);
  }

  const statusToneClass = !response
    ? 'text-slate-400'
    : response.status >= 200 && response.status < 300
      ? 'text-emerald-600 dark:text-emerald-400'
      : response.status >= 400 && response.status < 500
        ? 'text-amber-600 dark:text-amber-400'
        : 'text-red-600 dark:text-red-400';

  return (
    <div className="space-y-4">
      {/* Top Request Controls Bar */}
      <section className="rounded-xl border border-slate-200 bg-white p-3.5 sm:p-4 dark:border-slate-800 dark:bg-[#0D1320]">
        <div className="mb-3 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
          <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-lg border border-slate-200/80 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#070B12]">
            {PRESET_LABELS.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => applyPreset(item.id)}
                className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors sm:min-h-0 ${
                  preset === item.id
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1A2334] dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="flex items-center justify-between gap-2 text-xs text-slate-500 sm:justify-end dark:text-slate-400">
            <div className="flex items-center gap-2">
              <span>{liveDiscovered ? 'Live Account Registry' : 'Gemini Web Catalog'}</span>
              <span aria-hidden="true">·</span>
            </div>
            <button
              type="button"
              onClick={onRefreshModels}
              disabled={loadingModels}
              className="inline-flex min-h-[36px] items-center gap-1 font-medium text-slate-700 hover:text-emerald-600 disabled:opacity-50 sm:min-h-0 dark:text-slate-300 dark:hover:text-emerald-400"
            >
              <RefreshCw className={`h-3 w-3 ${loadingModels ? 'animate-spin' : ''}`} />
              <span>Sync Models</span>
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <div className="flex min-w-0 flex-1 overflow-hidden rounded-lg border border-slate-200 bg-slate-50 focus-within:border-emerald-500 focus-within:ring-2 focus-within:ring-emerald-500/20 dark:border-slate-700/90 dark:bg-[#070B12]">
            <select
              aria-label="HTTP Method"
              value={method}
              onChange={(e) => setMethod(e.target.value as 'GET' | 'POST')}
              className="min-h-[44px] border-r border-slate-200 bg-slate-100 px-3 py-2 font-mono text-xs font-semibold text-emerald-700 outline-none sm:min-h-0 dark:border-slate-800 dark:bg-[#111827] dark:text-emerald-400"
            >
              <option value="POST">POST</option>
              <option value="GET">GET</option>
            </select>
            <input
              type="text"
              aria-label="Request Path"
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/v1/chat/completions"
              className="min-h-[44px] w-full min-w-0 bg-transparent px-3 py-2 font-mono text-xs text-slate-900 outline-none sm:min-h-0 dark:text-slate-100"
            />
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            {authState.authRequired && !authState.authenticated && (
              <input
                type="password"
                aria-label="API Key or APP_PASSWORD"
                value={apiKeyInput}
                onChange={(e) => handleApiKeyUpdate(e.target.value)}
                placeholder="APP_PASSWORD / API Key"
                className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 sm:min-h-0 sm:w-48 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-100"
              />
            )}

            <button
              type="button"
              onClick={() => void handleSendRequest()}
              disabled={running}
              className="inline-flex min-h-[44px] w-full shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-0 sm:w-auto dark:bg-emerald-600 dark:hover:bg-emerald-500"
            >
              <Play className="h-3.5 w-3.5" />
              <span>{running ? 'Sending...' : 'Send Request'}</span>
              <span className="hidden font-mono text-[10px] font-medium text-emerald-100/80 lg:inline">
                Ctrl+↵
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Unified Split Postman Request / Response Workbench */}
      <div className="grid grid-cols-1 items-stretch divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white lg:grid-cols-[minmax(420px,48%)_1fr] lg:divide-x lg:divide-y-0 dark:divide-slate-800 dark:border-slate-800 dark:bg-[#0D1320]">
        {/* Left Pane: Request Builder */}
        <section className="flex min-w-0 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50/80 px-3.5 py-2.5 sm:px-4 dark:border-slate-800 dark:bg-[#0A0F1A]">
            <div className="flex max-w-full items-center gap-1 overflow-x-auto">
              {(
                [
                  ['body', 'Body'],
                  ['headers', `Headers (${headers.filter((h) => h.enabled).length})`],
                  ['snippet', 'Code Snippet'],
                  ['history', `History (${history.length})`],
                ] as Array<[typeof reqTab, string]>
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setReqTab(tabKey)}
                  className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors sm:min-h-0 ${
                    reqTab === tabKey
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1A2334] dark:text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {bodyMode !== 'none' && reqTab === 'body' && (
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {bodyMode === 'multipart' && generateWireMode === 'multipart-form'
                  ? 'multipart/form-data'
                  : 'application/json'}
              </span>
            )}
          </div>

          <div className="flex-1 p-3.5 sm:p-4">
            {reqTab === 'body' && bodyMode === 'none' && (
              <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                <code className="font-mono">{method}</code> requests do not send a request body. Edit headers or click{' '}
                <strong>Send Request</strong>.
              </div>
            )}

            {reqTab === 'body' && bodyMode === 'multipart' && (
              <div className="space-y-4">
                <div className="space-y-2.5 border-b border-slate-100 pb-3 dark:border-slate-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200/80 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#070B12]">
                      <button
                        type="button"
                        onClick={() => {
                          setGenerateWireMode('multipart-form');
                          setPath('/api/generate/fast');
                          setPreset('fast-binary');
                          setSelectedModel('gemini-auto');
                          setThinkingMode('off');
                          setJsonMode(false);
                        }}
                        className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          generateWireMode === 'multipart-form'
                            ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1A2334] dark:text-emerald-300'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        Fast Binary (Original)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setGenerateWireMode('base64-json');
                          setPath('/api/generate');
                          setPreset('multipart');
                        }}
                        className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          generateWireMode === 'base64-json'
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1A2334] dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        Base64 JSON
                      </button>
                    </div>

                    {generateWireMode === 'base64-json' ? (
                      <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200/80 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#070B12]">
                        <button
                          type="button"
                          onClick={() => setBase64Format('data-uri')}
                          className={`rounded-md px-2 py-1 font-mono text-[11px] font-medium transition-colors ${
                            base64Format === 'data-uri'
                              ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1A2334] dark:text-emerald-300'
                              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                          }`}
                        >
                          data:image/...
                        </button>
                        <button
                          type="button"
                          onClick={() => setBase64Format('raw')}
                          className={`rounded-md px-2 py-1 font-mono text-[11px] font-medium transition-colors ${
                            base64Format === 'raw'
                              ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1A2334] dark:text-emerald-300'
                              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                          }`}
                        >
                          Raw Base64
                        </button>
                      </div>
                    ) : (
                      <span className="font-mono text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                        Zero Base64 · Original unmodified bytes
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="playground-model-mp"
                        className="mb-1.5 block text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        Real Gemini Web Model
                      </label>
                      <select
                        id="playground-model-mp"
                        value={selectedModel}
                        onChange={(e) => handleModelChange(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700/90 dark:bg-[#070B12] dark:text-slate-100"
                      >
                        {models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id} — {m.displayName}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="playground-thinking-mp"
                        className="mb-1.5 block text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        Thinking Mode (Upstream Trace)
                      </label>
                      <select
                        id="playground-thinking-mp"
                        value={thinkingMode}
                        onChange={(e) => setThinkingMode(e.target.value as ThinkingMode)}
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700/90 dark:bg-[#070B12] dark:text-slate-100"
                      >
                        {THINKING_MODE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.id} — {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-slate-700 dark:text-slate-300">
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="mr-1 font-medium text-slate-500 dark:text-slate-400">
                        Quick Thinking:
                      </span>
                      {THINKING_MODE_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setThinkingMode(opt.id)}
                          className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold transition-colors ${
                            thinkingMode === opt.id
                              ? 'bg-emerald-700 text-white dark:bg-emerald-600'
                              : 'border border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300'
                          }`}
                        >
                          {opt.shortLabel}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center gap-4">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={temporaryChat}
                          onChange={(e) => setTemporaryChat(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 dark:border-slate-600"
                        />
                        <span>Temporary Chat</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={jsonMode}
                          onChange={(e) => setJsonMode(e.target.checked)}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 dark:border-slate-600"
                        />
                        <span>Strict JSON Mode (Auto-Repair)</span>
                      </label>
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="playground-prompt"
                      className="text-xs font-semibold text-slate-800 dark:text-slate-200"
                    >
                      Prompt
                    </label>
                    <button
                      type="button"
                      onClick={() => setPrompt(DEFAULT_EXTRACTION_PROMPT)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Reset Default</span>
                    </button>
                  </div>
                  <textarea
                    id="playground-prompt"
                    rows={5}
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    placeholder="Enter instructions for Gemini..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 font-mono text-xs leading-relaxed text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-100"
                  />
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {generateWireMode === 'base64-json'
                        ? 'Base64 Images (images[] JSON array)'
                        : 'Binary Image Files (multipart files[])'}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                      {images.length} {images.length === 1 ? 'image' : 'images'} ·{' '}
                      {formatByteCount(totalBytes)} / {formatByteCount(maxUploadBytes)}
                    </span>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => fileInputRef.current?.click()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        fileInputRef.current?.click();
                      }
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragging(true);
                    }}
                    onDragLeave={() => setIsDragging(false)}
                    onDrop={handleDrop}
                    className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-3.5 text-center text-xs font-medium transition-colors ${
                      isDragging
                        ? 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300'
                        : 'border-slate-300 bg-slate-50 text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-400 dark:hover:border-slate-600'
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        if (e.target.files?.length) void addFiles(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <Upload className="h-4 w-4 shrink-0" />
                    <span>
                      {generateWireMode === 'base64-json'
                        ? 'Drop original images, browse, or press Ctrl+V to encode as Base64'
                        : 'Drop original images, browse, or press Ctrl+V (zero blur, no Base64)'}
                    </span>
                  </div>

                  {images.length > 0 && (
                    <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-3">
                      {images.map((img, idx) => (
                        <div
                          key={img.id}
                          className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-[#070B12]"
                        >
                          <div className="relative h-20 bg-slate-200 dark:bg-slate-800">
                            <img
                              src={img.previewUrl}
                              alt={img.name}
                              referrerPolicy="no-referrer"
                              className="h-full w-full object-cover"
                            />
                            <button
                              type="button"
                              onClick={() => removeImage(img.id)}
                              aria-label={`Remove ${img.name}`}
                              className="absolute top-1 right-1 flex h-7 w-7 items-center justify-center rounded bg-slate-950/80 text-white hover:bg-red-600 sm:h-5 sm:w-5"
                            >
                              <X className="h-3.5 w-3.5 sm:h-3 sm:w-3" />
                            </button>
                          </div>
                          <div className="flex items-center justify-between px-2 py-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                            <span>#{idx + 1}</span>
                            <span className="tabular-nums">{formatByteCount(img.bytes)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {generateWireMode === 'base64-json' ? (
                  <div className="space-y-1.5 pt-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-mono font-semibold text-slate-600 dark:text-slate-400">
                        Synchronized JSON Payload Preview (images: Base64[])
                      </span>
                      <button
                        type="button"
                        onClick={() => void copyText('gen-json', generateJsonPayload)}
                        className="inline-flex items-center gap-1 font-mono font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                      >
                        {copiedKey === 'gen-json' ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        <span>{copiedKey === 'gen-json' ? 'Copied Full JSON' : 'Copy Full JSON'}</span>
                      </button>
                    </div>
                    <SyntaxCodeBlock
                      code={maskBase64InJsonPreview(generateJsonPayload)}
                      mode="json"
                      wrap={true}
                      maxHeightClass="max-h-[190px]"
                      ariaLabel="Synchronized /api/generate Base64 JSON payload preview"
                    />
                  </div>
                ) : (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2.5 text-xs text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/30 dark:text-emerald-200">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                      <span className="font-semibold">
                        POST /api/generate/fast · Original Binary Stream
                      </span>
                      {images.length > 0 && estimatedBase64Bytes > 0 && (
                        <span className="tabular-nums">
                          Original Binary: {formatByteCount(totalBytes)} vs Base64 JSON: ~
                          {formatByteCount(estimatedBase64Bytes)} (
                          {Math.max(
                            1,
                            Math.round((1 - totalBytes / estimatedBase64Bytes) * 100),
                          )}
                          % smaller)
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-emerald-900/90 dark:text-emerald-300/90">
                      Streams your original unmodified JPEG, PNG, or WebP bytes directly via <code className="font-mono">multipart/form-data</code> (or raw <code className="font-mono">image/*</code> body) with zero canvas resizing or Base64 overhead.
                    </p>
                  </div>
                )}
              </div>
            )}

            {reqTab === 'body' && bodyMode === 'json' && (
              <div className="space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1 rounded-lg border border-slate-200/80 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-[#070B12]">
                      <button
                        type="button"
                        onClick={() => setJsonEditorMode('visual')}
                        className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          jsonEditorMode === 'visual'
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1A2334] dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        Visual Composer
                      </button>
                      <button
                        type="button"
                        onClick={() => setJsonEditorMode('raw')}
                        className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          jsonEditorMode === 'raw'
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1A2334] dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        Raw JSON
                      </button>
                    </div>

                    <select
                      aria-label="Target Model"
                      value={selectedModel}
                      onChange={(e) => handleModelChange(e.target.value)}
                      className="max-w-[200px] rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-100"
                    >
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.id}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="Thinking Mode"
                      value={thinkingMode}
                      onChange={(e) => {
                        const nextMode = e.target.value as ThinkingMode;
                        setThinkingMode(nextMode);
                        syncJsonBodyFromVisual({ thinkingMode: nextMode });
                      }}
                      className="max-w-[175px] rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-100"
                    >
                      {THINKING_MODE_OPTIONS.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          Thinking: {opt.shortLabel}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <input
                      ref={jsonImageInputRef}
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      multiple
                      className="hidden"
                      onChange={(e) => {
                        void injectImageIntoJsonPayload(e.target.files);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => jsonImageInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      <ImagePlus className="h-3 w-3" />
                      <span>Attach Image</span>
                    </button>
                    {jsonEditorMode === 'raw' && (
                      <button
                        type="button"
                        onClick={formatJsonBody}
                        className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        Format JSON
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => applyPreset(preset)}
                      className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300 dark:hover:bg-slate-800"
                    >
                      Reset
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-700 dark:text-slate-300">
                  <div className="flex flex-wrap items-center gap-4">
                    {preset !== 'claude' && (
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={jsonOutputMode}
                          onChange={(e) => {
                            const nextVal = e.target.checked;
                            setJsonOutputMode(nextVal);
                            syncJsonBodyFromVisual({ jsonOutput: nextVal });
                          }}
                          className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                        />
                        <span>
                          {preset === 'openai'
                            ? 'JSON Object Mode (response_format)'
                            : 'JSON MIME (responseMimeType)'}
                        </span>
                      </label>
                    )}

                    <label className="inline-flex cursor-pointer items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={streamSse}
                        onChange={(e) => handleStreamToggle(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                      />
                      <span>Stream SSE (text/event-stream)</span>
                    </label>
                  </div>

                  <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    Synced with application/json
                  </span>
                </div>

                {jsonEditorMode === 'visual' ? (
                  <div className="space-y-3.5">
                    <div className="space-y-1.5">
                      <label
                        htmlFor="playground-json-system"
                        className="block text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        {preset === 'gemini'
                          ? 'System Instruction (systemInstruction.parts)'
                          : 'System Prompt (role: system)'}
                      </label>
                      <input
                        id="playground-json-system"
                        type="text"
                        value={jsonSystemPrompt}
                        onChange={(e) => {
                          const nextSys = e.target.value;
                          setJsonSystemPrompt(nextSys);
                          syncJsonBodyFromVisual({ systemPrompt: nextSys });
                        }}
                        placeholder="Optional system instruction..."
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-100"
                      />
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor="playground-json-user"
                        className="block text-xs font-semibold text-slate-800 dark:text-slate-200"
                      >
                        User Message Content
                      </label>
                      <textarea
                        id="playground-json-user"
                        rows={4}
                        value={jsonUserPrompt}
                        onChange={(e) => {
                          const nextUser = e.target.value;
                          setJsonUserPrompt(nextUser);
                          syncJsonBodyFromVisual({ userPrompt: nextUser });
                        }}
                        placeholder="Enter user message..."
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs leading-relaxed text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-100"
                      />
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Multimodal Image Attachments (Auto-Base64 in JSON)
                        </span>
                        <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                          {images.length} {images.length === 1 ? 'image' : 'images'} ·{' '}
                          {Math.round(totalBytes / 1024)} KB
                        </span>
                      </div>

                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => jsonImageInputRef.current?.click()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            jsonImageInputRef.current?.click();
                          }
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          setIsDragging(true);
                        }}
                        onDragLeave={() => setIsDragging(false)}
                        onDrop={handleDrop}
                        className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-3 text-center text-xs font-medium transition-colors ${
                          isDragging
                            ? 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/30 dark:text-emerald-300'
                            : 'border-slate-300 bg-slate-50 text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-400 dark:hover:border-slate-600'
                        }`}
                      >
                        <Upload className="h-4 w-4 shrink-0" />
                        <span>
                          Drop or paste (Ctrl+V) images to embed as{' '}
                          <code className="font-mono">
                            {preset === 'openai'
                              ? 'image_url'
                              : preset === 'claude'
                                ? 'source.base64'
                                : 'inlineData'}
                          </code>
                        </span>
                      </div>

                      {images.length > 0 && (
                        <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-3">
                          {images.map((img, idx) => (
                            <div
                              key={img.id}
                              className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-[#070B12]"
                            >
                              <div className="relative h-16 bg-slate-200 dark:bg-slate-800">
                                <img
                                  src={img.previewUrl}
                                  alt={img.name}
                                  referrerPolicy="no-referrer"
                                  className="h-full w-full object-cover"
                                />
                                <button
                                  type="button"
                                  onClick={() => removeImage(img.id)}
                                  aria-label={`Remove ${img.name}`}
                                  className="absolute top-1 right-1 flex h-6 w-6 items-center justify-center rounded bg-slate-950/80 text-white hover:bg-red-600"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                              <div className="flex items-center justify-between px-2 py-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                                <span>#{idx + 1}</span>
                                <span className="tabular-nums">
                                  {Math.round(img.bytes / 1024)} KB
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Synchronized JSON Payload Preview
                        </span>
                        <button
                          type="button"
                          onClick={() => setJsonEditorMode('raw')}
                          className="font-mono font-semibold text-emerald-700 hover:underline dark:text-emerald-400"
                        >
                          Edit Raw JSON &rarr;
                        </button>
                      </div>
                      <SyntaxCodeBlock
                        code={maskBase64InJsonPreview(rawBody)}
                        mode="json"
                        wrap={true}
                        maxHeightClass="max-h-[190px]"
                        ariaLabel="Synchronized JSON Payload Preview"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      {jsonValidation.valid ? (
                        <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                          <span>Valid JSON</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 font-medium text-amber-700 dark:text-amber-400">
                          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                          <span className="max-w-[340px] truncate">{jsonValidation.error}</span>
                        </span>
                      )}
                      <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {jsonValidation.lineCount} lines
                      </span>
                    </div>

                    <textarea
                      aria-label="JSON Request Body"
                      rows={15}
                      spellCheck={false}
                      value={rawBody}
                      onChange={(e) => handleRawJsonEdit(e.target.value)}
                      className={`w-full rounded-lg border bg-slate-50 p-3 font-mono text-xs leading-relaxed text-slate-900 outline-none focus:border-emerald-500 dark:bg-[#070B12] dark:text-slate-100 ${
                        jsonValidation.valid
                          ? 'border-slate-200 dark:border-slate-800'
                          : 'border-amber-400 dark:border-amber-700/80'
                      }`}
                    />
                  </div>
                )}
              </div>
            )}

            {reqTab === 'headers' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                  <span>Configure HTTP headers sent with this request</span>
                  <button
                    type="button"
                    onClick={() =>
                      setHeaders((prev) => [
                        ...prev,
                        { id: crypto.randomUUID(), key: '', value: '', enabled: true },
                      ])
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    <Plus className="h-3 w-3" />
                    <span>Add Header</span>
                  </button>
                </div>

                {headers.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-200 py-8 text-center text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                    No custom headers configured. Click <strong>Add Header</strong> to add one.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {headers.map((row) => (
                      <div key={row.id} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                        <input
                          type="checkbox"
                          checked={row.enabled}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((h) => (h.id === row.id ? { ...h, enabled: e.target.checked } : h)),
                            )
                          }
                          aria-label={`Enable header ${row.key}`}
                          className="h-4 w-4 shrink-0 rounded border-slate-300 text-emerald-600 sm:h-3.5 sm:w-3.5"
                        />
                        <input
                          type="text"
                          value={row.key}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((h) => (h.id === row.id ? { ...h, key: e.target.value } : h)),
                            )
                          }
                          placeholder="Header name"
                          className="min-h-[40px] min-w-[120px] flex-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 sm:min-h-0 sm:w-2/5 sm:flex-none dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-100"
                        />
                        <input
                          type="text"
                          value={row.value}
                          onChange={(e) =>
                            setHeaders((prev) =>
                              prev.map((h) => (h.id === row.id ? { ...h, value: e.target.value } : h)),
                            )
                          }
                          placeholder="Value"
                          className="min-h-[40px] min-w-[140px] flex-1 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 sm:min-h-0 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => setHeaders((prev) => prev.filter((h) => h.id !== row.id))}
                          aria-label={`Delete header ${row.key}`}
                          className="flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-red-500 sm:min-h-0 sm:min-w-0 dark:hover:bg-slate-800"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {reqTab === 'snippet' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1 rounded-lg border border-slate-200/80 bg-slate-100 p-1 dark:border-slate-800 dark:bg-[#070B12]">
                    {(
                      [
                        ['curl', 'cURL'],
                        ['python', 'Python'],
                        ['node', 'Node.js'],
                      ] as const
                    ).map(([lang, label]) => (
                      <button
                        key={lang}
                        type="button"
                        onClick={() => setSnippetLang(lang)}
                        className={`rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          snippetLang === lang
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1A2334] dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    onClick={() => void copyText('snippet', generatedSnippet)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200"
                  >
                    {copiedKey === 'snippet' ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedKey === 'snippet' ? 'Copied' : 'Copy Code'}</span>
                  </button>
                </div>

                <SyntaxCodeBlock
                  code={generatedSnippet}
                  mode="plain"
                  wrap={false}
                  maxHeightClass="max-h-[440px]"
                  ariaLabel={`${snippetLang} code snippet`}
                />
              </div>
            )}

            {reqTab === 'history' && (
              <div className="space-y-2">
                {history.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
                    Requests executed during this session will appear here for instant replay.
                  </div>
                ) : (
                  history.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setPreset(item.preset);
                        setMethod(item.method);
                        setPath(item.path);
                        setHeaders(item.headers);
                        setRawBody(item.rawBody);
                        setBodyMode(
                          item.preset === 'multipart'
                            ? 'multipart'
                            : item.method === 'GET'
                              ? 'none'
                              : 'json',
                        );
                        setReqTab('body');
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-left text-xs transition-colors hover:border-emerald-500/60 dark:border-slate-800 dark:bg-[#070B12]"
                    >
                      <div className="flex min-w-0 items-center gap-2 font-mono">
                        <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                          {item.method}
                        </span>
                        <span className="truncate text-slate-800 dark:text-slate-200">{item.path}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        <span>{item.status}</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.durationMs} ms</span>
                        <span aria-hidden="true">·</span>
                        <span>{item.timestamp}</span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        </section>

        {/* Right Pane: Response Inspector */}
        <section className="flex min-w-0 flex-col">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-slate-50/80 px-3.5 py-2.5 sm:px-4 dark:border-slate-800 dark:bg-[#0A0F1A]">
            <div className="flex max-w-full items-center gap-1 overflow-x-auto">
              {(
                [
                  ['pretty', 'Pretty'],
                  ['raw', 'Raw'],
                  ['headers', `Headers${response ? ` (${response.headers.length})` : ''}`],
                ] as Array<[typeof respTab, string]>
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setRespTab(tabKey)}
                  className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors sm:min-h-0 ${
                    respTab === tabKey
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1A2334] dark:text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2.5 font-mono text-xs tabular-nums">
              {response ? (
                <>
                  <span className={`inline-flex items-center gap-1 font-semibold ${statusToneClass}`}>
                    {response.status >= 200 && response.status < 300 ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>
                      {response.status} {response.statusText}
                    </span>
                  </span>
                  <span className="text-slate-400 dark:text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300">
                    <Clock className="h-3 w-3" />
                    {response.durationMs} ms
                  </span>
                  <span className="text-slate-400 dark:text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-slate-600 dark:text-slate-300">
                    {response.sizeBytes >= 1024
                      ? `${(response.sizeBytes / 1024).toFixed(1)} KB`
                      : `${response.sizeBytes} B`}
                  </span>
                  {respTab !== 'headers' && (
                    <button
                      type="button"
                      onClick={() => setWrapLines((w) => !w)}
                      aria-pressed={wrapLines}
                      className={`inline-flex min-h-[36px] items-center gap-1 rounded-md border px-2 py-1 font-sans text-[11px] font-semibold transition-colors sm:min-h-0 ${
                        wrapLines
                          ? 'border-emerald-500/50 bg-emerald-50 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-950/40 dark:text-emerald-300'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-300'
                      }`}
                    >
                      <WrapText className="h-3 w-3" />
                      <span>Wrap</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void copyText('resp', response.prettyText || response.rawText)}
                    className="inline-flex min-h-[36px] items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 font-sans text-[11px] font-semibold text-slate-700 hover:bg-slate-100 sm:min-h-0 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200"
                  >
                    {copiedKey === 'resp' ? (
                      <Check className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    <span>{copiedKey === 'resp' ? 'Copied' : 'Copy'}</span>
                  </button>
                </>
              ) : (
                <span className="text-slate-500 dark:text-slate-400">Ready</span>
              )}
            </div>
          </div>

          <div className="flex-1 p-3.5 sm:p-4">
            {clientError && (
              <div
                role="alert"
                className="mb-3 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/70 dark:bg-red-950/50 dark:text-red-300"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{clientError}</span>
              </div>
            )}

            {running ? (
              <div className="space-y-3 py-4">
                <div className="h-4 w-1/2 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
                <div className="h-4 w-full animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
                <div className="h-4 w-5/6 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
                <div className="h-44 w-full animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              </div>
            ) : !response ? (
              <div className="flex h-full min-h-[340px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-[#070B12]/60 dark:text-slate-400">
                <p className="max-w-sm leading-relaxed">
                  Select a protocol preset above (<strong>Multipart</strong>, <strong>OpenAI</strong>,{' '}
                  <strong>Claude</strong>, or <strong>Gemini Native</strong>), choose a real model and{' '}
                  <strong>Thinking Mode</strong>, and click <strong>Send Request</strong>.
                </p>
              </div>
            ) : respTab === 'headers' ? (
              <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-400">
                    <tr>
                      <th className="px-3 py-2 font-semibold">Header</th>
                      <th className="px-3 py-2 font-semibold">Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-mono dark:divide-slate-800">
                    {response.headers.map(([k, v]) => (
                      <tr key={k}>
                        <td className="px-3 py-2 font-medium text-slate-800 dark:text-slate-200">{k}</td>
                        <td className="px-3 py-2 break-all text-slate-600 dark:text-slate-400">{v}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : respTab === 'raw' ? (
              <SyntaxCodeBlock
                code={response.rawText}
                mode={response.isSse ? 'sse' : 'plain'}
                wrap={wrapLines}
                maxHeightClass="max-h-[560px]"
                ariaLabel="Raw response body"
              />
            ) : (
              <div className="space-y-3">
                {(() => {
                  const hMap = new Map(
                    response.headers.map(([k, v]) => [k.toLowerCase(), v]),
                  );
                  const remReq = hMap.get('x-ratelimit-remaining-requests');
                  const limReq = hMap.get('x-ratelimit-limit-requests');
                  const modelDayRem = hMap.get('x-ratelimit-model-remaining-day');
                  const modelDayLim = hMap.get('x-ratelimit-model-limit-day');
                  const resetReq = hMap.get('x-ratelimit-reset-requests');
                  const retryAfter = hMap.get('retry-after');
                  if (!remReq && !modelDayRem && response.status !== 429) return null;
                  return (
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 font-mono text-[11px] tabular-nums ${
                        response.status === 429
                          ? 'border-red-300 bg-red-50 text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200'
                          : 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-300'
                      }`}
                    >
                      <span>
                        {response.status === 429 ? '429 Rate Limit Triggered' : 'X-RateLimit'}:{' '}
                        {remReq && limReq ? `Remaining ${remReq}/${limReq} req` : ''}
                        {modelDayRem && modelDayLim
                          ? ` · Model Daily ${modelDayRem}/${modelDayLim}`
                          : ''}
                      </span>
                      <span className="text-slate-500 dark:text-slate-400">
                        {retryAfter
                          ? `Retry-After: ${retryAfter}s`
                          : resetReq
                            ? `Window reset: ${resetReq}`
                            : ''}
                      </span>
                    </div>
                  );
                })()}
                {response.thoughtsText && (
                  <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 p-3.5 dark:border-indigo-900/60 dark:bg-indigo-950/30">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-indigo-900 dark:text-indigo-200">
                        <span>Upstream Reasoning Trace (thoughts)</span>
                        {response.resolvedThinkingMode && (
                          <span className="font-mono text-[11px] text-indigo-700 dark:text-indigo-300">
                            · mode={response.resolvedThinkingMode}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowThoughtsTrace((v) => !v)}
                        className="font-mono text-[11px] font-semibold text-indigo-700 hover:underline dark:text-indigo-300"
                      >
                        {showThoughtsTrace ? 'Collapse Trace' : 'Expand Trace'}
                      </button>
                    </div>
                    {showThoughtsTrace && (
                      <pre className="mt-2 max-h-[220px] overflow-y-auto whitespace-pre-wrap border-t border-indigo-200/70 pt-2 font-mono text-xs leading-relaxed text-slate-800 dark:border-indigo-900/60 dark:text-slate-200">
                        {response.thoughtsText}
                      </pre>
                    )}
                  </div>
                )}
                {response.isSse && response.sseCombinedText && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3.5 dark:border-emerald-900/60 dark:bg-emerald-950/30">
                    <div className="mb-1.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300">
                      Assembled Stream Output
                    </div>
                    <pre className="whitespace-pre-wrap font-mono text-xs leading-relaxed text-slate-900 dark:text-slate-100">
                      {response.sseCombinedText}
                    </pre>
                  </div>
                )}
                <SyntaxCodeBlock
                  code={response.prettyText}
                  mode={response.isSse ? 'sse' : response.isJson ? 'json' : 'plain'}
                  wrap={wrapLines}
                  maxHeightClass="max-h-[560px]"
                  ariaLabel="Formatted response body"
                />
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
