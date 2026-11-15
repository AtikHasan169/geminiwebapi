import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { AlertCircle, Check, Copy, Play, RefreshCw, RotateCcw, Upload, X } from 'lucide-react';
import type { AuthStatus, PublicModelInfo } from '../types.ts';

export const DEFAULT_EXTRACTION_PROMPT = `Extract all visible text and structured fields from the provided image(s) into clean JSON.

Rules:
- Preserve exact Bengali and English names from printed fields (ignore handwritten signatures).
- Convert all ID numbers and dates to English digits (0-9), with spaces removed from ID numbers.
- Format all dates as DD-MM-YYYY.
- Return ONLY valid JSON with no markdown explanation.`;

const FALLBACK_MODELS: PublicModelInfo[] = [
  { id: 'gemini-auto', displayName: 'Gemini Auto (Account Default)', category: 'auto', supportsThinking: true },
  { id: 'gemini-pro', displayName: 'Gemini Pro (Best Available Pro)', category: 'pro', supportsThinking: true },
  { id: 'gemini-flash', displayName: 'Gemini Flash (Fast)', category: 'flash', supportsThinking: true },
  { id: 'gemini-thinking', displayName: 'Gemini Thinking (Extended Reasoning)', category: 'thinking', supportsThinking: true },
];

interface StagedTestImage {
  id: string;
  blob: Blob;
  previewUrl: string;
  name: string;
  compressedBytes: number;
}

const MAX_DIMENSION = 1600;
const JPEG_QUALITY = 0.8;
const MAX_TOTAL_BYTES = 4_500_000;
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

async function compressForUpload(file: File): Promise<StagedTestImage> {
  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    throw new Error(`Unsupported file type (${file.type || 'unknown'}). Use JPEG, PNG, or WEBP.`);
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Unable to decode "${file.name}".`));
      el.src = objectUrl;
    });

    let width = img.naturalWidth || img.width;
    let height = img.naturalHeight || img.height;
    if (width > MAX_DIMENSION || height > MAX_DIMENSION) {
      if (width >= height) {
        height = Math.round((height * MAX_DIMENSION) / width);
        width = MAX_DIMENSION;
      } else {
        width = Math.round((width * MAX_DIMENSION) / height);
        height = MAX_DIMENSION;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(img, 0, 0, width, height);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (res) => (res ? resolve(res) : reject(new Error('Image compression failed.'))),
        'image/jpeg',
        JPEG_QUALITY,
      );
    });

    return {
      id: crypto.randomUUID(),
      blob,
      previewUrl: URL.createObjectURL(blob),
      name: file.name || 'image.jpg',
      compressedBytes: blob.size,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

interface TesterViewProps {
  authState: AuthStatus;
  adminToken?: string | null;
  clearSignal: number;
  modelsRefreshSignal: number;
  onHasContentChange: (hasContent: boolean) => void;
}

export function TesterView({
  authState,
  adminToken,
  clearSignal,
  modelsRefreshSignal,
  onHasContentChange,
}: TesterViewProps) {
  const [prompt, setPrompt] = useState(DEFAULT_EXTRACTION_PROMPT);
  const [models, setModels] = useState<PublicModelInfo[]>(FALLBACK_MODELS);
  const [selectedModel, setSelectedModel] = useState('gemini-auto');
  const [liveDiscovered, setLiveDiscovered] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [thinking, setThinking] = useState(false);
  const [jsonMode, setJsonMode] = useState(false);

  const [images, setImages] = useState<StagedTestImage[]>([]);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ model: string; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const fetchModels = useCallback(async (forceRefresh = false) => {
    setLoadingModels(true);
    try {
      const res = await fetch(forceRefresh ? '/api/models?refresh=1' : '/api/models');
      if (!res.ok) return;
      const data = (await res.json()) as {
        models?: PublicModelInfo[];
        liveDiscovered?: boolean;
      };
      if (Array.isArray(data.models) && data.models.length > 0) {
        setModels(data.models);
        setLiveDiscovered(Boolean(data.liveDiscovered));
      }
    } catch {
      // Keep fallback list
    } finally {
      setLoadingModels(false);
    }
  }, []);

  useEffect(() => {
    void fetchModels(modelsRefreshSignal > 0);
  }, [fetchModels, modelsRefreshSignal]);

  useEffect(() => {
    onHasContentChange(
      images.length > 0 || result !== null || prompt !== DEFAULT_EXTRACTION_PROMPT,
    );
  }, [images.length, result, prompt, onHasContentChange]);

  useEffect(() => {
    if (clearSignal === 0) return;
    setImages((prev) => {
      prev.forEach((img) => URL.revokeObjectURL(img.previewUrl));
      return [];
    });
    setPrompt(DEFAULT_EXTRACTION_PROMPT);
    setResult(null);
    setError('');
  }, [clearSignal]);

  // Support Ctrl+V image paste while TesterView is mounted
  useEffect(() => {
    function handlePaste(e: ClipboardEvent) {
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
  }, []);

  async function addFiles(fileList: FileList | File[]) {
    setError('');
    const nextBatch: StagedTestImage[] = [];
    for (const file of Array.from(fileList)) {
      try {
        nextBatch.push(await compressForUpload(file));
      } catch (err) {
        setError((err as Error).message || 'Failed to read image.');
      }
    }
    if (nextBatch.length > 0) {
      setImages((prev) => [...prev, ...nextBatch]);
    }
  }

  function removeImage(id: string) {
    setImages((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((i) => i.id !== id);
    });
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files?.length) {
      void addFiles(e.dataTransfer.files);
    }
  }

  const totalBytes = images.reduce((sum, img) => sum + img.compressedBytes, 0);

  async function handleRun() {
    if (running) return;
    if (!prompt.trim()) {
      setError('Prompt cannot be empty.');
      return;
    }
    if (totalBytes > MAX_TOTAL_BYTES) {
      setError('Total image payload exceeds 4.5 MB limit.');
      return;
    }

    setError('');
    setRunning(true);
    setResult(null);

    try {
      const form = new FormData();
      form.append('prompt', prompt.trim());
      form.append('model', selectedModel);
      form.append('thinking', thinking ? 'true' : 'false');
      form.append('json_mode', jsonMode ? 'true' : 'false');
      images.forEach((img, idx) => {
        form.append('files', img.blob, `image_${idx + 1}.jpg`);
      });

      const headers: Record<string, string> = {};
      if (adminToken) {
        headers['X-Admin-Token'] = adminToken;
      } else if (authState.authRequired && !authState.authenticated && apiKeyInput.trim()) {
        headers['X-API-Key'] = apiKeyInput.trim();
      }

      const res = await fetch('/api/generate', {
        method: 'POST',
        headers,
        body: form,
      });

      const body = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        model?: string;
        text?: string;
        detail?: string;
        error?: { message?: string };
      };

      if (!res.ok) {
        let errMessage = body.detail || body.error?.message || `Request failed (${res.status}).`;
        if (errMessage.trim().startsWith('{')) {
          try {
            const nested = JSON.parse(errMessage) as { error?: { message?: string } };
            if (nested.error?.message) errMessage = nested.error.message;
          } catch {
            // Keep errMessage
          }
        }
        throw new Error(errMessage);
      }

      setResult({
        model: body.model || selectedModel,
        text: body.text || '',
      });
    } catch (err) {
      const msg = (err as Error).message || 'Unexpected error during extraction.';
      setError(
        msg === 'Failed to fetch'
          ? 'Could not reach /api/generate. Check that the server is running and wait a moment if it just restarted.'
          : msg,
      );
    } finally {
      setRunning(false);
    }
  }

  async function handleCopyResult() {
    if (!result) return;
    await navigator.clipboard.writeText(result.text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(360px,46%)_1fr]">
      {/* Left: Model + Prompt + Picture Upload */}
      <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
        <div className="space-y-2 border-b border-slate-100 pb-3 dark:border-slate-800">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="tester-model"
              className="text-xs font-semibold text-slate-900 dark:text-slate-100"
            >
              Gemini Version · {liveDiscovered ? 'Live Account List' : 'Default Aliases'}
            </label>
            <button
              type="button"
              onClick={() => void fetchModels(true)}
              disabled={loadingModels}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <RefreshCw className={`h-3 w-3 ${loadingModels ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          <select
            id="tester-model"
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id} — {m.displayName}
              </option>
            ))}
          </select>

          <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-slate-700 dark:text-slate-300">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={thinking}
                onChange={(e) => setThinking(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
              />
              <span>Extended Thinking</span>
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={jsonMode}
                onChange={(e) => setJsonMode(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-700 focus:ring-emerald-600"
              />
              <span>Strict JSON Mode (Auto-Repair)</span>
            </label>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="tester-prompt"
              className="text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              Extraction Prompt
            </label>
            <button
              type="button"
              onClick={() => setPrompt(DEFAULT_EXTRACTION_PROMPT)}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Reset to Default</span>
            </button>
          </div>
          <textarea
            id="tester-prompt"
            rows={7}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Enter instructions for Gemini..."
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs leading-relaxed text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
          />
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              Upload Pictures (Optional)
            </span>
            <span className="font-mono tabular-nums text-slate-500 dark:text-slate-400">
              {images.length} {images.length === 1 ? 'file' : 'files'} ·{' '}
              {Math.round(totalBytes / 1024)} KB / 4,500 KB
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
            className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-4 text-center text-xs font-medium transition-colors ${
              isDragging
                ? 'border-emerald-600 bg-emerald-50 text-emerald-800 dark:border-emerald-500 dark:bg-emerald-950/40 dark:text-emerald-300'
                : 'border-slate-300 bg-slate-50 text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:bg-slate-950/60 dark:text-slate-300'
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
            <span>Drop images, click to browse, or press Ctrl+V to paste</span>
          </div>

          {images.length > 0 && (
            <div className="grid grid-cols-3 gap-2 pt-1">
              {images.map((img, idx) => (
                <div
                  key={img.id}
                  className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-950"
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
                      className="absolute top-1 right-1 flex h-5 w-5 items-center justify-center rounded bg-slate-950/75 text-white hover:bg-red-600"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                  <div className="flex items-center justify-between px-2 py-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                    <span>#{idx + 1}</span>
                    <span className="tabular-nums">{Math.round(img.compressedBytes / 1024)} KB</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {authState.authRequired && !authState.authenticated && (
          <div className="space-y-1 border-t border-slate-100 pt-3 dark:border-slate-800">
            <label
              htmlFor="tester-api-key"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              APP_PASSWORD / X-API-Key (Required when protected)
            </label>
            <input
              id="tester-api-key"
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="Enter APP_PASSWORD or sign in via Cookie Admin"
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-900 outline-none focus:border-emerald-600 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>
        )}

        <button
          type="button"
          onClick={() => void handleRun()}
          disabled={running || !prompt.trim()}
          className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
        >
          <Play className="h-4 w-4" />
          <span>{running ? 'Running & Auto-Deleting Chat...' : 'Test Extraction'}</span>
        </button>
      </section>

      {/* Right: Output Panel */}
      <section className="space-y-3">
        {error && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-900/70 dark:bg-red-950/60 dark:text-red-300"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900">
          <div className="mb-3 flex items-center justify-between gap-3 border-b border-slate-100 pb-3 dark:border-slate-800">
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Extraction Output
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {result
                  ? `Model: ${result.model} · Temporary turn + auto-deleted`
                  : 'Response from POST /api/generate will appear here'}
              </p>
            </div>
            {result && (
              <button
                type="button"
                onClick={() => void handleCopyResult()}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  copied
                    ? 'bg-emerald-700 text-white'
                    : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                }`}
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? 'Copied!' : 'Copy Output'}</span>
              </button>
            )}
          </div>

          {running ? (
            <div className="space-y-2.5">
              <div className="h-4 w-2/3 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 w-full animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-4 w-5/6 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
              <div className="h-24 w-full animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            </div>
          ) : result ? (
            <pre className="max-h-[540px] overflow-auto whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
              {result.text}
            </pre>
          ) : (
            <div className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
              Select a model version, adjust the prompt (or click <strong>Reset to Default</strong>),
              optionally attach images, and click <strong>Test Extraction</strong>.
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
