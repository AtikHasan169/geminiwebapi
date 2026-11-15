import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Check, Copy, KeyRound, Moon, ShieldCheck, Sun } from 'lucide-react';
import { DeployGuideView } from './components/DeployGuideView.tsx';
import { LoginGate } from './components/LoginGate.tsx';
import { TesterView } from './components/TesterView.tsx';
import { TopBar } from './components/TopBar.tsx';
import type { AuthStatus, CookieStatus } from './types.ts';

type SnippetTab = 'python' | 'openai' | 'curl-image' | 'curl-openai' | 'node';
type CookieInputMode = 'header' | 'pair';

export default function App() {
  const [authState, setAuthState] = useState<AuthStatus>({
    authRequired: false,
    authenticated: true,
  });
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<'test' | 'admin' | 'deploy'>('test');
  const [isDark, setIsDark] = useState(false);

  const [clearSignal, setClearSignal] = useState(0);
  const [modelsRefreshSignal, setModelsRefreshSignal] = useState(0);
  const [testerHasContent, setTesterHasContent] = useState(false);

  const [cookieStatus, setCookieStatus] = useState<CookieStatus | null>(null);
  const [cookieMode, setCookieMode] = useState<CookieInputMode>('header');
  const [cookieHeader, setCookieHeader] = useState('');
  const [psid, setPsid] = useState('');
  const [psidts, setPsidts] = useState('');
  const [authUser, setAuthUser] = useState('');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [snippetTab, setSnippetTab] = useState<SnippetTab>('python');
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  function buildAdminHeaders(tokenOverride?: string | null): Record<string, string> {
    const t = tokenOverride ?? adminToken;
    return t ? { 'X-Admin-Token': t } : {};
  }

  async function refreshCookieStatus(tokenOverride?: string | null) {
    try {
      const res = await fetch('/api/admin/cookies', {
        headers: buildAdminHeaders(tokenOverride),
      });
      if (res.status === 401) {
        setAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (res.ok) {
        const nextStatus = (await res.json()) as CookieStatus;
        setCookieStatus(nextStatus);
        if (nextStatus.authUser) setAuthUser(nextStatus.authUser);
      }
    } catch {
      // Ignore transient network error
    }
  }

  useEffect(() => {
    fetch('/api/auth/status')
      .then((res) => res.json() as Promise<AuthStatus>)
      .then((status) => {
        setAuthState(status);
        if (!status.authRequired || status.authenticated) {
          void refreshCookieStatus();
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  async function handleSaveCookies(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (cookieMode === 'header' && !cookieHeader.trim()) return;
    if (cookieMode === 'pair' && (!psid.trim() || !psidts.trim())) return;

    setSaving(true);
    setFeedback(null);

    try {
      const payload =
        cookieMode === 'header'
          ? {
              mode: 'header',
              cookie_header: cookieHeader.trim(),
              auth_user: authUser.trim(),
            }
          : {
              mode: 'pair',
              secure_1psid: psid.trim(),
              secure_1psidts: psidts.trim(),
              auth_user: authUser.trim(),
            };

      const res = await fetch('/api/admin/cookies', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAdminHeaders(),
        },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as CookieStatus & { detail?: string };
      if (res.status === 401) {
        setAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (!res.ok) {
        setFeedback({ type: 'err', text: body.detail || 'Failed to validate and save cookies.' });
        return;
      }
      setCookieHeader('');
      setPsid('');
      setPsidts('');
      setCookieStatus(body);
      setModelsRefreshSignal((s) => s + 1);
      const count = body.availableModels?.length || 0;
      setFeedback({
        type: 'ok',
        text: `Validated session, encrypted to server disk, and discovered ${count} model options.`,
      });
    } catch {
      setFeedback({ type: 'err', text: 'Network error while saving cookies.' });
    } finally {
      setSaving(false);
    }
  }

  async function handleClearCookies() {
    setFeedback(null);
    const res = await fetch('/api/admin/cookies', {
      method: 'DELETE',
      headers: buildAdminHeaders(),
    });
    if (res.status === 401) {
      setAdminToken(null);
      setAuthState({ authRequired: true, authenticated: false });
      return;
    }
    if (res.ok) {
      setCookieStatus((await res.json()) as CookieStatus);
      setModelsRefreshSignal((s) => s + 1);
      setFeedback({ type: 'ok', text: 'Cleared encrypted runtime cookies.' });
    }
  }

  async function handleLogout() {
    await fetch('/api/logout', { method: 'POST', headers: buildAdminHeaders() });
    setAdminToken(null);
    setCookieStatus(null);
    setCookieHeader('');
    setPsid('');
    setPsidts('');
    setFeedback(null);
    setAuthState({ authRequired: true, authenticated: false });
  }

  function handleLoginSuccess(token?: string) {
    const nextToken = token || null;
    setAdminToken(nextToken);
    setAuthState({ authRequired: true, authenticated: true });
    void refreshCookieStatus(nextToken);
  }

  function getSnippet(tab: SnippetTab): string {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const generateUrl = `${origin}/api/generate`;
    const openaiBase = `${origin}/v1`;

    if (tab === 'python') {
      return `import requests

resp = requests.post(
    "${generateUrl}",
    headers={"Authorization": "Bearer YOUR_APP_PASSWORD"},
    data={
        "prompt": "Extract the fields from this image into JSON.",
        "model": "gemini-auto",   # or gemini-pro / gemini-flash / gemini-thinking
        "json_mode": "true",
    },
    files=[("files", ("photo.jpg", open("photo.jpg", "rb"), "image/jpeg"))],
    timeout=90,
)
resp.raise_for_status()
print(resp.json()["text"])`;
    }

    if (tab === 'openai') {
      return `from openai import OpenAI

client = OpenAI(base_url="${openaiBase}", api_key="YOUR_APP_PASSWORD")
resp = client.chat.completions.create(
    model="gemini-auto",  # or gemini-pro / gemini-flash / gemini-thinking
    messages=[{"role": "user", "content": "Return JSON with status=ok"}],
    response_format={"type": "json_object"},
)
print(resp.choices[0].message.content)`;
    }

    if (tab === 'curl-image') {
      return `curl -X POST "${generateUrl}" \\
  -H "Authorization: Bearer YOUR_APP_PASSWORD" \\
  -F "prompt=Describe the contents of this image" \\
  -F "model=gemini-auto" \\
  -F "files=@photo.jpg"`;
    }

    if (tab === 'curl-openai') {
      return `curl -X POST "${openaiBase}/chat/completions" \\
  -H "Authorization: Bearer YOUR_APP_PASSWORD" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"gemini-auto","messages":[{"role":"user","content":"Hello!"}]}'`;
    }

    return `const form = new FormData();
form.append("prompt", "Extract text from this photo");
form.append("model", "gemini-auto");
form.append("json_mode", "true");
form.append("files", new Blob([imageBytes], { type: "image/jpeg" }), "photo.jpg");

const res = await fetch("${generateUrl}", {
  method: "POST",
  headers: { Authorization: "Bearer YOUR_APP_PASSWORD" },
  body: form,
});
const data = await res.json();
console.log(data.text);`;
  }

  async function handleCopySnippet() {
    await navigator.clipboard.writeText(getSnippet(snippetTab));
    setCopiedSnippet(true);
    setTimeout(() => setCopiedSnippet(false), 1500);
  }

  const isAdminLocked = authState.authRequired && !authState.authenticated;

  const statusLabel = !cookieStatus
    ? 'Checking status...'
    : !cookieStatus.configured
      ? 'Not Configured'
      : [
          cookieStatus.source === 'admin_store' ? 'Encrypted Store' : 'Env Fallback',
          cookieStatus.mode === 'header' ? 'Full Header' : 'Cookie Pair',
          cookieStatus.authUser ? `/u/${cookieStatus.authUser}` : null,
          cookieStatus.fingerprint ? `#${cookieStatus.fingerprint}` : null,
        ]
          .filter(Boolean)
          .join(' · ');

  const canSubmitCookies =
    !saving &&
    (cookieMode === 'header' ? cookieHeader.trim().length > 0 : Boolean(psid.trim() && psidts.trim()));

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <TopBar
        activeView={activeView}
        onSelectView={setActiveView}
        authRequired={authState.authRequired}
        authenticated={authState.authenticated}
        onLogout={() => void handleLogout()}
        primaryActionLabel={activeView === 'admin' ? 'Clear Cookies' : 'Clear Test'}
        onPrimaryAction={() => {
          if (activeView === 'admin') {
            void handleClearCookies();
          } else {
            setClearSignal((c) => c + 1);
          }
        }}
        primaryActionDisabled={
          activeView === 'admin'
            ? isAdminLocked || cookieStatus?.source !== 'admin_store'
            : activeView === 'test'
              ? !testerHasContent
              : true
        }
      />

      <main className="mx-auto max-w-[1200px] space-y-6 px-6 py-6">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 pb-4 dark:border-slate-800">
          <div>
            <h1 className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              {activeView === 'test'
                ? 'Stateless Extraction Tester'
                : activeView === 'admin'
                  ? 'Cookie Admin & Script Gateway'
                  : 'Python FastAPI Deployment Files'}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {activeView === 'test'
                ? 'Select any live Gemini model version, edit prompt or upload images, and run a single temporary turn'
                : activeView === 'admin'
                  ? 'Dual full-header or 1PSID/1PSIDTS encrypted cookie store + OpenAI & multipart API snippets'
                  : 'Standalone Python FastAPI + gemini-webapi package ready for hosting'}
            </p>
          </div>

          <button
            type="button"
            onClick={() => setIsDark((d) => !d)}
            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{isDark ? 'Light Mode' : 'Dark Mode'}</span>
          </button>
        </div>

        {activeView === 'test' && (
          <TesterView
            authState={authState}
            adminToken={adminToken}
            clearSignal={clearSignal}
            modelsRefreshSignal={modelsRefreshSignal}
            onHasContentChange={setTesterHasContent}
          />
        )}

        {activeView === 'deploy' &&
          (isAdminLocked ? (
            <LoginGate onSuccess={handleLoginSuccess} />
          ) : (
            <DeployGuideView adminToken={adminToken} />
          ))}

        {activeView === 'admin' &&
          (isAdminLocked ? (
            <LoginGate onSuccess={handleLoginSuccess} />
          ) : (
            <div className="mx-auto max-w-[960px] space-y-6">
              {!authState.authRequired && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200">
                  <strong>APP_PASSWORD is not set.</strong> Set{' '}
                  <code className="font-mono">APP_PASSWORD</code> in your host environment
                  variables to lock Cookie Admin and require Bearer/X-API-Key auth.
                </div>
              )}

              <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400">
                      <KeyRound className="h-4 w-4" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                        Google Session Cookies
                      </h2>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Live-validated against Gemini, encrypted on disk, and never exposed back to
                        the browser.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300">
                    <ShieldCheck
                      className={`h-4 w-4 ${
                        cookieStatus?.configured
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-slate-400'
                      }`}
                    />
                    <span className="font-mono">{statusLabel}</span>
                  </div>
                </div>

                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="inline-flex rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                    <button
                      type="button"
                      onClick={() => setCookieMode('header')}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                        cookieMode === 'header'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                      }`}
                    >
                      Full Cookie Header (Recommended)
                    </button>
                    <button
                      type="button"
                      onClick={() => setCookieMode('pair')}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                        cookieMode === 'pair'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-300'
                      }`}
                    >
                      1PSID / 1PSIDTS Pair
                    </button>
                  </div>
                </div>

                <form onSubmit={handleSaveCookies} className="space-y-4">
                  {cookieMode === 'header' ? (
                    <div>
                      <label
                        htmlFor="cookie-header-input"
                        className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                      >
                        Full Browser Cookie Header (from F12 &rarr; Network &rarr;{' '}
                        <code className="font-mono">otAQ7b</code> Request Cookie header)
                      </label>
                      <textarea
                        id="cookie-header-input"
                        rows={4}
                        autoComplete="off"
                        value={cookieHeader}
                        onChange={(e) => setCookieHeader(e.target.value)}
                        placeholder="Paste full Cookie header: __Secure-1PSID=...; __Secure-1PSIDTS=...; NID=..."
                        required
                        className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                      />
                    </div>
                  ) : (
                    <>
                      <div>
                        <label
                          htmlFor="psid-input"
                          className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                        >
                          __Secure-1PSID
                        </label>
                        <input
                          id="psid-input"
                          type="password"
                          autoComplete="off"
                          value={psid}
                          onChange={(e) => setPsid(e.target.value)}
                          placeholder="Paste __Secure-1PSID cookie value"
                          required
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="psidts-input"
                          className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                        >
                          __Secure-1PSIDTS
                        </label>
                        <input
                          id="psidts-input"
                          type="password"
                          autoComplete="off"
                          value={psidts}
                          onChange={(e) => setPsidts(e.target.value)}
                          placeholder="Paste __Secure-1PSIDTS cookie value"
                          required
                          className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-sm text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                        />
                      </div>
                    </>
                  )}

                  <div>
                    <label
                      htmlFor="auth-user-input"
                      className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                    >
                      Google Account Slot (Optional — e.g. <code className="font-mono">2</code> for{' '}
                      <code className="font-mono">/u/2/app</code>, blank for default)
                    </label>
                    <input
                      id="auth-user-input"
                      type="text"
                      inputMode="numeric"
                      value={authUser}
                      onChange={(e) => setAuthUser(e.target.value.replace(/[^\d]/g, ''))}
                      placeholder="Leave empty unless Gemini URL has /u/<number>/"
                      className="w-full max-w-xs rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-600/20 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                    />
                  </div>

                  {feedback && (
                    <div
                      role={feedback.type === 'err' ? 'alert' : 'status'}
                      className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                        feedback.type === 'err'
                          ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/70 dark:bg-red-950/60 dark:text-red-300'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/60 dark:text-emerald-300'
                      }`}
                    >
                      {feedback.text}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-3 pt-1">
                    <button
                      type="submit"
                      disabled={!canSubmitCookies}
                      className="rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
                    >
                      {saving ? 'Validating & Encrypting...' : 'Save & Validate Cookies'}
                    </button>
                  </div>
                </form>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      Call From External Scripts
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Supports multipart <code className="font-mono">POST /api/generate</code> and
                      OpenAI <code className="font-mono">POST /v1/chat/completions</code> with{' '}
                      <code className="font-mono">Authorization: Bearer &lt;APP_PASSWORD&gt;</code>
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
                    {(
                      [
                        ['python', 'Python Multipart'],
                        ['openai', 'OpenAI SDK'],
                        ['curl-image', 'cURL + Image'],
                        ['curl-openai', 'cURL OpenAI'],
                        ['node', 'Node.js'],
                      ] as Array<[SnippetTab, string]>
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setSnippetTab(key)}
                        className={`whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors ${
                          snippetTab === key
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
                  {getSnippet(snippetTab)}
                </pre>

                <div className="mt-3 flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    Every call runs as a single temporary turn and immediately deletes the chat on
                    completion.
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopySnippet()}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                      copiedSnippet
                        ? 'bg-emerald-700 text-white'
                        : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                    }`}
                  >
                    {copiedSnippet ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    <span>{copiedSnippet ? 'Copied!' : 'Copy Snippet'}</span>
                  </button>
                </div>
              </section>
            </div>
          ))}
      </main>
    </div>
  );
}
