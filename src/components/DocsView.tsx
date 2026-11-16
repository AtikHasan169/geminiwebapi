import { useState } from 'react';
import { Check, Copy, Play } from 'lucide-react';
import { SyntaxCodeBlock } from './SyntaxCodeBlock.tsx';
import type { PresetKey } from '../types.ts';

interface DocsViewProps {
  onOpenInPlayground: (preset: PresetKey) => void;
}

interface ProtocolCardSpec {
  id: PresetKey;
  title: string;
  endpoints: string;
  authSummary: string;
  description: string;
  snippet: string;
}

export function DocsView({ onOpenInPlayground }: DocsViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-host.example.com';

  const protocols: ProtocolCardSpec[] = [
    {
      id: 'fast-binary',
      title: '01. Fast Binary Extraction API — Direct WebP / Multipart Stream (Fastest)',
      endpoints: 'POST /api/generate/fast',
      authSummary: 'Authorization: Bearer <APP_PASSWORD> · X-API-Key · Session',
      description:
        'Lowest-latency extraction method (~35–50% smaller wire payload than Base64 JSON). Streams raw binary images via multipart/form-data (files) or direct Content-Type: image/webp body, defaulting to gemini-2.5-flash with thinking_mode="off" and strict JSON auto-repair.',
      snippet: `import requests

# Fastest method: stream binary image directly (zero Base64 overhead)
with open("document.webp", "rb") as f:
    resp = requests.post(
        "${origin}/api/generate/fast",
        headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
        data={
            "prompt": "Extract all visible fields into JSON",
            "model": "gemini-2.5-flash",
            "thinking_mode": "off",
            "json_mode": "true",
        },
        files=[("files", ("document.webp", f, "image/webp"))],
        timeout=60,
    )
resp.raise_for_status()
data = resp.json()
print(f"Completed in {data['duration_ms']}ms ({data['payload_bytes']} bytes):")
print(data["text"])`,
    },
    {
      id: 'multipart',
      title: '02. Gateway Extraction API — Base64 JSON & Multi-Mode Thinking',
      endpoints: 'POST /api/generate',
      authSummary: 'Authorization: Bearer <APP_PASSWORD> · X-API-Key · Session',
      description:
        'Accepts both application/json (with Base64 strings or data:image/... URIs in images[]) and multipart/form-data binary uploads. Supports thinking_mode: "off" | "auto" | "minimal" | "low" | "medium" | "high" and returns live upstream thoughts.',
      snippet: `import base64
import requests

with open("document.jpg", "rb") as f:
    image_b64 = base64.b64encode(f.read()).decode("utf-8")

resp = requests.post(
    "${origin}/api/generate",
    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
    json={
        "prompt": "Extract fields into JSON",
        "model": "gemini-2.5-pro",       # gemini-2.5-flash | gemini-2.5-pro | gemini-3.0-pro
        "thinking_mode": "high",         # off | auto | minimal | low | medium | high
        "json_mode": True,
        "images": [image_b64],
    },
    timeout=90,
)
payload = resp.json()
print("Upstream thoughts:", payload.get("thoughts"))
print("Output:", payload["text"])`,
    },
    {
      id: 'openai',
      title: '03. OpenAI Chat Completions JSON Standard (with reasoning_effort)',
      endpoints: 'POST /v1/chat/completions · GET /v1/models',
      authSummary: 'Authorization: Bearer <APP_PASSWORD> · X-API-Key',
      description:
        'Compatible with official OpenAI SDKs, LangChain, and LiteLLM. Supports reasoning_effort ("minimal", "low", "medium", "high") or thinking_mode ("off"), returning upstream thoughts in message.reasoning_content.',
      snippet: `from openai import OpenAI

client = OpenAI(
    base_url="${origin}/v1",
    api_key="YOUR_APP_PASSWORD",
)

resp = client.chat.completions.create(
    model="gemini-2.5-flash-thinking",
    reasoning_effort="high",  # minimal | low | medium | high
    messages=[{"role": "user", "content": "Return JSON with status='ok'"}],
    response_format={"type": "json_object"},
)
print("Reasoning trace:", getattr(resp.choices[0].message, "reasoning_content", None))
print("Answer:", resp.choices[0].message.content)`,
    },
    {
      id: 'claude',
      title: '04. Anthropic Claude Messages JSON Standard (with budget_tokens)',
      endpoints: 'POST /v1/messages · POST /v1/messages/count_tokens · GET /claude/v1/models',
      authSummary: 'x-api-key: <APP_PASSWORD> · Authorization: Bearer',
      description:
        'Compatible with the official Anthropic SDK and Claude Code clients. Maps thinking.budget_tokens (<=1024 minimal, <=4096 low, <=16384 medium, >16384 high) and emits native {"type": "thinking", "thinking": ...} content blocks.',
      snippet: `import anthropic

client = anthropic.Anthropic(
    base_url="${origin}",
    api_key="YOUR_APP_PASSWORD",
)

msg = client.messages.create(
    model="gemini-2.5-pro",
    max_tokens=4096,
    thinking={"type": "enabled", "budget_tokens": 8192},
    system="Respond concisely.",
    messages=[{"role": "user", "content": "Summarize stateless gateways."}],
)
for block in msg.content:
    print(block.type, getattr(block, "thinking", None) or getattr(block, "text", None))`,
    },
    {
      id: 'gemini',
      title: '05. Google Gemini Native v1beta JSON Standard (with thinkingConfig)',
      endpoints: 'GET /v1beta/models · POST /v1beta/models/{model}:generateContent · :streamGenerateContent',
      authSummary: 'x-goog-api-key: <APP_PASSWORD> · ?key=<APP_PASSWORD>',
      description:
        'Matches Google Generative Language v1beta REST & GenAI SDK schemas. Supports generationConfig.thinkingConfig (thinkingLevel: MINIMAL/LOW/MEDIUM/HIGH or thinkingBudget) and returns {"text": ..., "thought": true} parts.',
      snippet: `curl -X POST "${origin}/v1beta/models/gemini-2.5-pro:generateContent" \\
  -H "x-goog-api-key: YOUR_APP_PASSWORD" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contents": [{"role": "user", "parts": [{"text": "Hello Gemini!"}]}],
    "generationConfig": {
      "responseMimeType": "application/json",
      "thinkingConfig": {"thinkingLevel": "HIGH", "thinkingBudget": 24576}
    }
  }'`,
    },
  ];

  async function handleCopy(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 1400);
  }

  return (
    <div className="space-y-6">
      {/* Production Protocol Selection Guide */}
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0D1320]">
        <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
            Production Protocol Selection Guide: <code className="font-mono">application/json</code> (Base64) &amp;{' '}
            <code className="font-mono">multipart/form-data</code>
          </h2>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Send images as Base64 JSON strings across any endpoint, or use raw binary multipart when desired.
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-[#070B12] dark:text-slate-400">
              <tr>
                <th className="px-5 py-2.5 font-semibold">Criterion</th>
                <th className="px-4 py-2.5 font-semibold">
                  SDK JSON Protocols (<code className="font-mono">OpenAI · Claude · Gemini</code>)
                </th>
                <th className="px-5 py-2.5 font-semibold">
                  Gateway Extraction API (<code className="font-mono">POST /api/generate</code>)
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700 dark:divide-slate-800 dark:text-slate-300">
              <tr>
                <td className="px-5 py-2.5 font-medium text-slate-900 dark:text-slate-100">Content-Type</td>
                <td className="px-4 py-2.5 font-mono">application/json</td>
                <td className="px-5 py-2.5 font-mono">application/json (Default) · multipart/form-data</td>
              </tr>
              <tr>
                <td className="px-5 py-2.5 font-medium text-slate-900 dark:text-slate-100">Image Input Formats</td>
                <td className="px-4 py-2.5">
                  Data URI (<code className="font-mono">data:image/...;base64,...</code>), raw Base64 string, or{' '}
                  <code className="font-mono">http(s)</code> URL.
                </td>
                <td className="px-5 py-2.5">
                  JSON <code className="font-mono">images: [&quot;&lt;raw_base64_or_data_uri&gt;&quot;]</code>, or binary{' '}
                  <code className="font-mono">files</code> via <code className="font-mono">FormData</code>.
                </td>
              </tr>
              <tr>
                <td className="px-5 py-2.5 font-medium text-slate-900 dark:text-slate-100">Primary Production Use</td>
                <td className="px-4 py-2.5">
                  Drop-in compatibility with official OpenAI, Anthropic, and Google GenAI SDKs, agent frameworks, and SSE chat streams.
                </td>
                <td className="px-5 py-2.5">
                  Direct OCR and structured JSON extraction using simple Base64 JSON payloads or binary file streams.
                </td>
              </tr>
              <tr>
                <td className="px-5 py-2.5 font-medium text-slate-900 dark:text-slate-100">Response Handling</td>
                <td className="px-4 py-2.5">
                  Standard SDK envelopes + <code className="font-mono">text/event-stream</code> SSE chunk framing.
                </td>
                <td className="px-5 py-2.5">
                  Clean <code className="font-mono">{'{ text, model, images_processed }'}</code> with automatic JSON repair.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Authentication & Architecture Strip */}
      <section className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#0D1320]">
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Authentication &amp; Accepted Headers
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              When <code className="font-mono">APP_PASSWORD</code> is set on the server, all generation and
              protocol model endpoints accept any of the standard SDK key mechanisms below:
            </p>
            <div className="mt-3 space-y-1.5 font-mono text-xs text-slate-800 dark:text-slate-200">
              <div>
                Authorization: Bearer &lt;APP_PASSWORD&gt; <span className="text-slate-500">· OpenAI / Multipart</span>
              </div>
              <div>
                x-api-key: &lt;APP_PASSWORD&gt; <span className="text-slate-500">· Anthropic Claude SDK</span>
              </div>
              <div>
                x-goog-api-key: &lt;APP_PASSWORD&gt; <span className="text-slate-500">· Google GenAI / ?key=</span>
              </div>
            </div>
          </div>

          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Stateless Execution Guarantee
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              Every call across all four API protocols executes inside an isolated single-turn context with{' '}
              <code className="font-mono">temporary=1</code> enabled, cleans Google web citation markers and code
              fence artifacts, persists rotated session cookies automatically, and deletes the Gemini conversation (
              <code className="font-mono">GzXR5e</code>) plus temporary image files in <code className="font-mono">finally</code>.
            </p>
          </div>
        </div>
      </section>

      {/* Protocol Reference Cards */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {protocols.map((proto) => (
          <section
            key={proto.id}
            className="flex min-w-0 flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-[#0D1320]"
          >
            <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3 dark:border-slate-800">
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-slate-900 dark:text-white">{proto.title}</h3>
                  <div className="mt-1 break-words font-mono text-xs text-emerald-700 dark:text-emerald-400">
                    {proto.endpoints}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onOpenInPlayground(proto.id)}
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-800 sm:min-h-0 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                >
                  <Play className="h-3 w-3" />
                  <span>Open in Playground</span>
                </button>
              </div>

              <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                {proto.description}
              </p>

              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                Auth: {proto.authSummary}
              </div>

              <SyntaxCodeBlock
                code={proto.snippet}
                mode="plain"
                wrap={false}
                maxHeightClass="max-h-[260px]"
                ariaLabel={`${proto.title} code example`}
              />
            </div>

            <div className="mt-3 flex justify-end">
              <button
                type="button"
                onClick={() => void handleCopy(proto.id, proto.snippet)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200"
              >
                {copiedId === proto.id ? (
                  <Check className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copiedId === proto.id ? 'Copied' : 'Copy Snippet'}</span>
              </button>
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

