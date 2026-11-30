import { useEffect, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Database,
  FileCode2,
  HardDrive,
  Rocket,
  Server,
  ShieldAlert,
  Terminal,
} from 'lucide-react';
import type { PythonExportFile } from '../types.ts';

interface DeployGuideViewProps {
  adminToken?: string | null;
}

type TargetPlatform = 'railway' | 'vercel';

const RAILWAY_ENV_TEMPLATE = `# Required: Protects Admin UI & acts as Bearer / x-api-key for all 4 API protocols
APP_PASSWORD=change-this-strong-password

# Recommended Option A: MongoDB connection (auto-detects Railway MONGO_URL or MONGODB_URI)
# If using Railway's built-in MongoDB service, reference: \${{MongoDB.MONGO_URL}}
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB_NAME=gemini_gateway

# Keep background Google 1PSIDTS cookie rotation alive 24/7 on Railway
GEMINI_AUTO_REFRESH=true`;

const RAILWAY_CLI_COMMANDS = `# Install Railway CLI (if not installed)
npm i -g @railway/cli

# Authenticate & link project
railway login
railway init

# Deploy multi-stage Dockerfile (React UI + Python FastAPI on dynamic $PORT)
railway up`;

const VERCEL_ENV_TEMPLATE = `# Required: Protects Admin UI & acts as Bearer / x-api-key for all 4 API protocols
APP_PASSWORD=change-this-strong-password

# Required for Serverless Persistence: MongoDB Atlas URI
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB_NAME=gemini_gateway`;

export function DeployGuideView({ adminToken }: DeployGuideViewProps) {
  const [files, setFiles] = useState<PythonExportFile[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>('railway.json');
  const [platform, setPlatform] = useState<TargetPlatform>('railway');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const headers: Record<string, string> = {};
    if (adminToken) {
      headers['X-Admin-Token'] = adminToken;
    }
    fetch('/api/python-bundle', { headers })
      .then(async (res) => {
        if (!res.ok) throw new Error('Unable to load deployment bundle files.');
        return (await res.json()) as { files: PythonExportFile[] };
      })
      .then((payload) => {
        if (!active) return;
        const loaded = payload.files || [];
        setFiles(loaded);
        if (loaded.length) {
          const preferred =
            loaded.find((f) => f.path === 'railway.json') ||
            loaded.find((f) => f.path === 'Dockerfile') ||
            loaded[0];
          setSelectedPath(preferred.path);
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

  async function copyQuickBlock(key: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedSnippet(key);
    setTimeout(() => setCopiedSnippet(null), 1600);
  }

  function selectConfigFile(pathName: string) {
    const found = files.find((f) => f.path === pathName);
    if (found) {
      setSelectedPath(found.path);
    }
  }

  return (
    <div className="space-y-6">
      {/* Dual Platform Header & Target Switcher */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex flex-col justify-between gap-4 md:flex-row md:items-center">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <Rocket className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                Dual-Platform Deployment Hub (Railway &amp; Vercel Ready)
              </h2>
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                Same Repo Works on Both
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              <code className="font-mono">railway.json</code> + multi-stage{' '}
              <code className="font-mono">Dockerfile</code> power 24/7 container deployments on
              Railway, while <code className="font-mono">vercel.json</code> continues to power
              serverless deployments on Vercel without conflict.
            </p>
          </div>

          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-1 dark:border-slate-800 dark:bg-[#090D16]">
            <button
              type="button"
              onClick={() => {
                setPlatform('railway');
                selectConfigFile('railway.json');
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                platform === 'railway'
                  ? 'bg-emerald-700 text-white dark:bg-emerald-600'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              <Server className="h-3.5 w-3.5" />
              <span>Railway (24/7 Container)</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setPlatform('vercel');
                selectConfigFile('vercel.json');
              }}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                platform === 'vercel'
                  ? 'bg-emerald-700 text-white dark:bg-emerald-600'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              <Cloud className="h-3.5 w-3.5" />
              <span>Vercel (Serverless)</span>
            </button>
          </div>
        </div>

        {platform === 'railway' ? (
          <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-3">
            {/* Step 1: Connect Repo or CLI */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-[#090D16]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  1. Build &amp; Dynamic $PORT
                </span>
                <button
                  type="button"
                  onClick={() => selectConfigFile('Dockerfile')}
                  className="font-mono text-[11px] font-medium text-emerald-700 underline hover:text-emerald-800 dark:text-emerald-400"
                >
                  View Dockerfile
                </button>
              </div>
              <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                Connect your GitHub repository in Railway (<strong>New Project &rarr; Deploy from GitHub repo</strong>). Railway automatically detects{' '}
                <code className="font-mono">railway.json</code> and builds the multi-stage{' '}
                <code className="font-mono">Dockerfile</code>:
              </p>
              <ul className="mt-2.5 space-y-1.5 text-xs text-slate-600 dark:text-slate-300">
                <li>
                  &bull; <strong>Stage 1 (Node 20):</strong> Compiles the full React dashboard into{' '}
                  <code className="font-mono">dist/</code>.
                </li>
                <li>
                  &bull; <strong>Stage 2 (Python 3.11):</strong> Runs FastAPI +{' '}
                  <code className="font-mono">gemini-webapi</code> on{' '}
                  <code className="font-mono">${'{PORT:-8000}'}</code> with healthchecks at{' '}
                  <code className="font-mono">/api/health</code>.
                </li>
                <li>
                  &bull; <strong>24/7 Cookie Rotation:</strong> Keeps{' '}
                  <code className="font-mono">GEMINI_AUTO_REFRESH=true</code> running in the
                  background so <code className="font-mono">1PSIDTS</code> never expires idle.
                </li>
              </ul>
            </div>

            {/* Step 2: Persistence (MongoDB or Railway Volume) */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-[#090D16]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  2. Database &amp; Persistence
                </span>
                <Database className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
              </div>
              <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                Both encrypted Google cookies (<code className="font-mono">cookie_sessions</code>)
                and rate-limit counters (<code className="font-mono">usage_limits</code>) support
                three Railway persistence modes automatically:
              </p>
              <div className="mt-2.5 space-y-2 text-xs text-slate-600 dark:text-slate-300">
                <div className="rounded border border-slate-200/80 bg-white p-2 dark:border-slate-800 dark:bg-[#111827]">
                  <strong className="text-slate-900 dark:text-slate-100">
                    Option A &middot; Railway MongoDB Plugin:
                  </strong>{' '}
                  Right-click canvas &rarr; <strong>Database &rarr; Add MongoDB</strong>. Pass{' '}
                  <code className="font-mono text-[11px]">MONGO_URL=${'{{MongoDB.MONGO_URL}}'}</code>{' '}
                  (auto-detected alongside <code className="font-mono text-[11px]">MONGODB_URI</code>).
                </div>
                <div className="rounded border border-slate-200/80 bg-white p-2 dark:border-slate-800 dark:bg-[#111827]">
                  <strong className="text-slate-900 dark:text-slate-100">
                    Option B &middot; Shared MongoDB Atlas:
                  </strong>{' '}
                  Use the exact same <code className="font-mono text-[11px]">MONGODB_URI</code> as
                  your Vercel deployment so both share cookies and usage quotas in real time.
                </div>
                <div className="rounded border border-slate-200/80 bg-white p-2 dark:border-slate-800 dark:bg-[#111827]">
                  <span className="inline-flex items-center gap-1 font-semibold text-slate-900 dark:text-slate-100">
                    <HardDrive className="h-3 w-3 text-emerald-600" />
                    Option C &middot; Railway Volume:
                  </span>{' '}
                  Attach a Volume at <code className="font-mono text-[11px]">/data</code>;{' '}
                  <code className="font-mono text-[11px]">RAILWAY_VOLUME_MOUNT_PATH</code> is
                  auto-detected for encrypted disk storage.
                </div>
              </div>
            </div>

            {/* Step 3: Variables & CLI Quick Copy */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-[#090D16]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  3. Railway Raw Editor &amp; CLI
                </span>
                <button
                  type="button"
                  onClick={() => copyQuickBlock('railway-env', RAILWAY_ENV_TEMPLATE)}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200"
                >
                  {copiedSnippet === 'railway-env' ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      <span>Copied .env</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Copy Raw .env</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-200 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-200">
                {RAILWAY_ENV_TEMPLATE}
              </pre>

              <div className="mt-3 flex items-center justify-between">
                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <Terminal className="h-3 w-3" />
                  Railway CLI Deploy
                </span>
                <button
                  type="button"
                  onClick={() => copyQuickBlock('railway-cli', RAILWAY_CLI_COMMANDS)}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200"
                >
                  {copiedSnippet === 'railway-cli' ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      <span>Copied CLI</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Copy Commands</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="mt-1.5 overflow-x-auto rounded border border-slate-200 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-200">
                {RAILWAY_CLI_COMMANDS}
              </pre>
            </div>
          </div>
        ) : (
          <div className="mt-5 grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-[#090D16]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  Vercel Serverless Architecture
                </span>
                <button
                  type="button"
                  onClick={() => selectConfigFile('vercel.json')}
                  className="font-mono text-[11px] font-medium text-emerald-700 underline hover:text-emerald-800 dark:text-emerald-400"
                >
                  View vercel.json
                </button>
              </div>
              <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                <code className="font-mono">vercel.json</code> builds the React Studio with{' '}
                <code className="font-mono">@vercel/static-build</code> and routes all 4 API
                protocols (<code className="font-mono">/api/*</code>,{' '}
                <code className="font-mono">/v1/*</code>,{' '}
                <code className="font-mono">/claude/*</code>,{' '}
                <code className="font-mono">/v1beta/*</code>) to the Python FastAPI serverless
                runtime (<code className="font-mono">api/index.py</code>).
              </p>
              <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                Tip: Point both Vercel and Railway to the same MongoDB Atlas{' '}
                <code className="font-mono">MONGODB_URI</code> to share encrypted session cookies
                and unified rate-limit counters across both deployments.
              </p>
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-4 dark:border-slate-800 dark:bg-[#090D16]">
              <div className="mb-2 flex items-center justify-between">
                <span className="font-mono text-xs font-semibold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                  Vercel Environment Variables
                </span>
                <button
                  type="button"
                  onClick={() => copyQuickBlock('vercel-env', VERCEL_ENV_TEMPLATE)}
                  className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200"
                >
                  {copiedSnippet === 'vercel-env' ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      <span>Copied .env</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Copy Variables</span>
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-200 bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-200">
                {VERCEL_ENV_TEMPLATE}
              </pre>
            </div>
          </div>
        )}
      </div>

      {/* Cookie Extraction Reminder */}
      <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
        <div className="mb-3 flex items-center gap-2 text-slate-900 dark:text-slate-100">
          <ShieldAlert className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          <h2 className="text-base font-semibold">
            Extracting Google Session Cookies (Zero-Redeploy Updates)
          </h2>
        </div>
        <ol className="list-decimal space-y-1.5 pl-5 text-sm text-slate-600 dark:text-slate-300">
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
            Paste them into the <strong>Admin</strong> tab on your deployed Railway or Vercel URL —
            they are encrypted and persisted to MongoDB immediately without redeploying.
          </li>
        </ol>
      </div>

      {/* Deployment Files Inspector */}
      <div className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Production Deployment Files (Railway + Vercel Bundle)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Includes <code className="font-mono">railway.json</code>, multi-stage{' '}
                <code className="font-mono">Dockerfile</code>,{' '}
                <code className="font-mono">vercel.json</code>, and all FastAPI + MongoDB modules.
              </p>
            </div>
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
          <div className="p-6 text-sm text-slate-500 dark:text-slate-400">
            Loading deployment files...
          </div>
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
