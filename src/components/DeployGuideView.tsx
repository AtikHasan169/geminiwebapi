import { useEffect, useState } from 'react';
import { Check, Copy, Server, ShieldAlert } from 'lucide-react';
import type { PythonExportFile } from '../types.ts';

interface DeployGuideViewProps {
  adminToken?: string | null;
}

export function DeployGuideView({ adminToken }: DeployGuideViewProps) {
  const [files, setFiles] = useState<PythonExportFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('api/index.py');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const headers: Record<string, string> = {};
    if (adminToken) {
      headers['X-Admin-Token'] = adminToken;
    }
    fetch('/api/python-bundle', { headers })
      .then(async (res) => {
        if (!res.ok) throw new Error('Unable to load Python deployment files.');
        return (await res.json()) as { files: PythonExportFile[] };
      })
      .then((payload) => {
        if (!active) return;
        setFiles(payload.files || []);
        if (payload.files?.length) {
          setSelectedPath(payload.files[0].path);
        }
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [adminToken]);

  const currentFile = files.find((f) => f.path === selectedPath) || files[0] || null;

  async function copyFileContent() {
    if (!currentFile) return;
    await navigator.clipboard.writeText(currentFile.content);
    setCopiedPath(currentFile.path);
    setTimeout(() => setCopiedPath(null), 1500);
  }

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="mb-3 flex items-center gap-2 text-slate-900 dark:text-slate-100">
            <ShieldAlert className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
            <h2 className="text-base font-semibold">
              Extracting Google Session Cookies
            </h2>
          </div>
          <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-600 dark:text-slate-300">
            <li>
              Sign in to <code className="font-mono text-xs">gemini.google.com</code> in a private
              Firefox window (recommended over Chromium to avoid early DBSC cookie rotation).
            </li>
            <li>
              Open DevTools (<code className="font-mono text-xs">F12</code>) &rarr;{' '}
              <strong>Network</strong> &rarr; copy the full <code className="font-mono text-xs">Cookie</code>{' '}
              header from <code className="font-mono text-xs">otAQ7b</code>, or copy{' '}
              <code className="font-mono text-xs">__Secure-1PSID</code> &amp;{' '}
              <code className="font-mono text-xs">__Secure-1PSIDTS</code> from Storage.
            </li>
            <li>
              Paste them into the <strong>Cookie Admin</strong> tab—no redeploy needed when they rotate.
            </li>
          </ol>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="mb-3 flex items-center gap-2 text-slate-900 dark:text-slate-100">
            <Server className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
            <h2 className="text-base font-semibold">
              Hosting Options (Docker / VPS vs. Vercel)
            </h2>
          </div>
          <div className="space-y-2 text-sm text-slate-600 dark:text-slate-300">
            <p>
              <strong>Render / Railway / Fly.io / VPS (Recommended):</strong> Deploy the included{' '}
              <code className="font-mono text-xs">Dockerfile</code>. Keeps{' '}
              <code className="font-mono text-xs">GEMINI_AUTO_REFRESH=true</code> alive continuously
              and preserves <code className="font-mono text-xs">COOKIE_STORE_PATH</code>.
            </p>
            <p>
              <strong>Vercel Serverless:</strong> Add <code className="font-mono text-xs">MONGODB_URI</code>{' '}
              (MongoDB Atlas) in Vercel Environment Variables to persist encrypted cookies and rotated{' '}
              <code className="font-mono text-xs">1PSIDTS</code> tokens across cold starts (or set{' '}
              <code className="font-mono text-xs">GEMINI_COOKIES</code> as a static fallback).
            </p>
          </div>
        </div>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Standalone Python FastAPI + gemini-webapi Package
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Supports all 4 API protocols (Multipart, OpenAI, Claude, Gemini Native).
            </p>
          </div>
          {currentFile && (
            <button
              type="button"
              onClick={copyFileContent}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                copiedPath === currentFile.path
                  ? 'bg-emerald-700 text-white'
                  : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200'
              }`}
            >
              {copiedPath === currentFile.path ? (
                <Check className="h-3.5 w-3.5" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              <span>
                {copiedPath === currentFile.path ? 'Copied File!' : `Copy ${currentFile.path}`}
              </span>
            </button>
          )}
        </div>

        {loading ? (
          <div className="p-6 text-sm text-slate-500 dark:text-slate-400">Loading export files...</div>
        ) : error ? (
          <div className="p-6 text-sm text-red-600 dark:text-red-400">{error}</div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr]">
            <div className="min-w-0 border-b border-slate-200 p-3 lg:border-r lg:border-b-0 dark:border-slate-800">
              <div className="flex flex-row gap-1 overflow-x-auto lg:flex-col">
                {files.map((file) => (
                  <button
                    key={file.path}
                    type="button"
                    onClick={() => setSelectedPath(file.path)}
                    className={`min-h-[38px] whitespace-nowrap rounded-lg px-3 py-2 text-left font-mono text-xs transition-colors sm:min-h-0 ${
                      selectedPath === file.path
                        ? 'bg-emerald-700 font-semibold text-white dark:bg-emerald-600'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    {file.path}
                  </button>
                ))}
              </div>
            </div>
            <div className="min-w-0 overflow-hidden p-4">
              {currentFile && (
                <pre className="max-h-[520px] overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs text-slate-800 dark:border-slate-800 dark:bg-[#090D16] dark:text-slate-200">
                  {currentFile.content}
                </pre>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
