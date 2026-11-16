import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity,
  Check,
  Copy,
  Database,
  KeyRound,
  LogOut,
  Moon,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import { DeployGuideView } from './components/DeployGuideView.tsx';
import { DocsView } from './components/DocsView.tsx';
import { LoginGate } from './components/LoginGate.tsx';
import { MobileNavBar } from './components/MobileNavBar.tsx';
import { ModelsView } from './components/ModelsView.tsx';
import { PlaygroundView } from './components/PlaygroundView.tsx';
import { TopBar } from './components/TopBar.tsx';
import type {
  AuthStatus,
  CookieStatus,
  ModelLimitRule,
  ModelsResponse,
  PlaygroundLaunchSpec,
  PresetKey,
  PublicModelInfo,
  StudioView,
  UsageSnapshot,
} from './types.ts';

const ADMIN_TOKEN_STORAGE_KEY = 'gemini_gateway_admin_token';

function readStoredAdminToken(): string | null {
  try {
    return window.sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredAdminToken(token: string | null): void {
  try {
    if (token) {
      window.sessionStorage.setItem(ADMIN_TOKEN_STORAGE_KEY, token);
    } else {
      window.sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage unavailability
  }
}

type SnippetTab = 'multipart' | 'openai' | 'claude' | 'gemini';
type CookieInputMode = 'header' | 'pair';

const FALLBACK_MODELS: PublicModelInfo[] = [
  {
    id: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    category: 'flash',
    supportsThinking: true,
    thinkingModes: ['off', 'auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'auto',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: '56fdd199312815e2',
    modelNumber: 1,
    description:
      'Gemini 2.5 Flash (upstream ID 56fdd199312815e2) with configurable direct or multi-mode thinking.',
  },
  {
    id: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    category: 'pro',
    supportsThinking: true,
    thinkingModes: ['off', 'auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'high',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: 'e051ce1aa80aa576',
    modelNumber: 2,
    description:
      'Gemini 2.5 Pro (upstream ID e051ce1aa80aa576) with deep multi-step reasoning and 1M context.',
  },
  {
    id: 'gemini-2.5-flash-thinking',
    displayName: 'Gemini 2.5 Flash Thinking',
    category: 'thinking',
    supportsThinking: true,
    thinkingModes: ['auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'high',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: '9d8ca3786ebdfbea',
    modelNumber: 3,
    description:
      'Dedicated Gemini 2.5 Flash Thinking tier (upstream ID 9d8ca3786ebdfbea) returning live upstream reasoning traces.',
  },
  {
    id: 'gemini-3.0-flash',
    displayName: 'Gemini 3.0 Flash',
    category: 'flash',
    supportsThinking: true,
    thinkingModes: ['off', 'auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'auto',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: '307bc569b3d25a93',
    modelNumber: 4,
    description:
      'Gemini 3.0 Flash (upstream ID 307bc569b3d25a93) with low-latency multimodal reasoning.',
  },
  {
    id: 'gemini-3.0-pro',
    displayName: 'Gemini 3.0 Pro',
    category: 'pro',
    supportsThinking: true,
    thinkingModes: ['off', 'auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'high',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: '203e6bb81620bcfe',
    modelNumber: 5,
    description:
      'Gemini 3.0 Pro (upstream ID 203e6bb81620bcfe) with full multi-mode thinking and live thought traces.',
  },
  {
    id: 'gemini-3.0-flash-thinking',
    displayName: 'Gemini 3.0 Flash Thinking',
    category: 'thinking',
    supportsThinking: true,
    thinkingModes: ['auto', 'minimal', 'low', 'medium', 'high'],
    defaultThinkingMode: 'high',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: 'b1e46a6037e6aa9f',
    modelNumber: 6,
    description:
      'Dedicated Gemini 3.0 Flash Thinking tier (upstream ID b1e46a6037e6aa9f) with internal chain-of-thought extraction.',
  },
  {
    id: 'gemini-deep-research',
    displayName: 'Gemini Deep Research',
    category: 'research',
    supportsThinking: true,
    thinkingModes: ['medium', 'high'],
    defaultThinkingMode: 'high',
    supportsVision: true,
    protocols: ['multipart', 'openai', 'claude', 'gemini'],
    isAvailable: true,
    isAlias: false,
    upstreamModelId: 'cd472a54d2ab8b9b',
    modelNumber: 7,
    description:
      'Gemini Deep Research tier (upstream ID cd472a54d2ab8b9b) for multi-hop synthesis and deep analysis.',
  },
];

const VIEW_META: Record<StudioView, { title: string; subtitle: string }> = {
  playground: {
    title: 'API Request Playground',
    subtitle:
      'Test Multipart, OpenAI, Anthropic Claude, and Google Gemini Native requests with multi-mode Thinking & X-RateLimit headers',
  },
  models: {
    title: 'Live Model Registry & Quotas',
    subtitle:
      'Real Gemini Web models discovered dynamically via otAQ7b RPC with live per-model daily & minute quota tracking',
  },
  docs: {
    title: 'Multi-Protocol API Reference',
    subtitle:
      'Drop-in base URLs, authentication headers, and multi-mode Thinking examples for external automation scripts',
  },
  admin: {
    title: 'Cookie Admin, MongoDB & Usage Limits',
    subtitle:
      'MongoDB Atlas encrypted cookie store, automatic RotateCookies recovery, and configurable gateway & per-model rate limits',
  },
  deploy: {
    title: 'Python FastAPI Export Bundle',
    subtitle: 'Standalone Docker, VPS, and Vercel-ready FastAPI backend mirroring all 4 gateway protocols',
  },
};

function getBarColorClass(ratio: number): string {
  if (ratio >= 0.95) return 'bg-red-600 dark:bg-red-500';
  if (ratio >= 0.75) return 'bg-amber-500';
  return 'bg-emerald-600 dark:bg-emerald-500';
}

export default function App() {
  const [authState, setAuthState] = useState<AuthStatus>({
    authRequired: false,
    authenticated: true,
  });
  const [authLoaded, setAuthLoaded] = useState(false);
  const [authCheckError, setAuthCheckError] = useState<string | null>(null);
  const [adminToken, setAdminToken] = useState<string | null>(() => readStoredAdminToken());
  const [activeView, setActiveView] = useState<StudioView>('playground');
  const [isDark, setIsDark] = useState(true);

  const [models, setModels] = useState<PublicModelInfo[]>(FALLBACK_MODELS);
  const [liveDiscovered, setLiveDiscovered] = useState(false);
  const [accountSlot, setAccountSlot] = useState('');
  const [loadingModels, setLoadingModels] = useState(false);

  const [usageSnapshot, setUsageSnapshot] = useState<UsageSnapshot | null>(null);
  const [limitsEnabled, setLimitsEnabled] = useState(true);
  const [rpmLimitInput, setRpmLimitInput] = useState(60);
  const [rpdLimitInput, setRpdLimitInput] = useState(1500);
  const [tpmLimitInput, setTpmLimitInput] = useState(250000);
  const [tpdLimitInput, setTpdLimitInput] = useState(2000000);
  const [modelLimitsInput, setModelLimitsInput] = useState<Record<string, ModelLimitRule>>({});
  const [savingLimits, setSavingLimits] = useState(false);
  const [resettingUsage, setResettingUsage] = useState(false);
  const [usageFeedback, setUsageFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null,
  );

  const [apiKeyInput, setApiKeyInput] = useState('');
  const [launchSpec, setLaunchSpec] = useState<PlaygroundLaunchSpec | null>(null);

  const [cookieStatus, setCookieStatus] = useState<CookieStatus | null>(null);
  const [cookieMode, setCookieMode] = useState<CookieInputMode>('header');
  const [cookieHeader, setCookieHeader] = useState('');
  const [psid, setPsid] = useState('');
  const [psidts, setPsidts] = useState('');
  const [authUser, setAuthUser] = useState('');
  const [saving, setSaving] = useState(false);
  const [refreshingSession, setRefreshingSession] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [snippetTab, setSnippetTab] = useState<SnippetTab>('openai');
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const updateAdminToken = useCallback((nextToken: string | null) => {
    setAdminToken(nextToken);
    writeStoredAdminToken(nextToken);
  }, []);

  const buildAdminHeaders = useCallback(
    (tokenOverride?: string | null): Record<string, string> => {
      const t = tokenOverride ?? adminToken;
      return t ? { 'X-Admin-Token': t } : {};
    },
    [adminToken],
  );

  const syncUsageFormFromSnapshot = useCallback((snap: UsageSnapshot) => {
    setUsageSnapshot(snap);
    setLimitsEnabled(Boolean(snap.config.enabled));
    setRpmLimitInput(snap.config.rpmLimit);
    setRpdLimitInput(snap.config.rpdLimit);
    setTpmLimitInput(snap.config.tpmLimit);
    setTpdLimitInput(snap.config.tpdLimit);
    setModelLimitsInput(snap.config.modelLimits || {});
  }, []);

  const mergeLiveUsageIntoModels = useCallback((snap: UsageSnapshot) => {
    setUsageSnapshot(snap);
    setModels((prev) =>
      prev.map((m) => {
        const nextUsage = snap.models?.[m.id];
        return nextUsage ? { ...m, usage: nextUsage } : m;
      }),
    );
  }, []);

  const fetchUsageSnapshot = useCallback(
    async (syncFormInputs = true) => {
      try {
        const res = await fetch('/api/usage');
        if (!res.ok) return;
        const snap = (await res.json()) as UsageSnapshot;
        if (snap && snap.config) {
          if (syncFormInputs) {
            syncUsageFormFromSnapshot(snap);
          }
          mergeLiveUsageIntoModels(snap);
        }
      } catch {
        // Ignore transient error
      }
    },
    [mergeLiveUsageIntoModels, syncUsageFormFromSnapshot],
  );

  const fetchModels = useCallback(
    async (forceRefresh = false) => {
      setLoadingModels(true);
      try {
        const res = await fetch(forceRefresh ? '/api/models?refresh=1' : '/api/models');
        if (!res.ok) return;
        const data = (await res.json()) as ModelsResponse;
        if (Array.isArray(data.models) && data.models.length > 0) {
          setModels(data.models);
          setLiveDiscovered(Boolean(data.liveDiscovered));
          setAccountSlot(data.accountSlot || '');
        }
        if (data.usage && data.usage.config) {
          syncUsageFormFromSnapshot(data.usage);
        }
      } catch {
        // Retain existing models list
      } finally {
        setLoadingModels(false);
      }
    },
    [syncUsageFormFromSnapshot],
  );

  const refreshCookieStatus = useCallback(
    async (tokenOverride?: string | null) => {
      try {
        const res = await fetch('/api/admin/cookies', {
          headers: buildAdminHeaders(tokenOverride),
        });
        if (res.status === 401) {
          updateAdminToken(null);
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
    },
    [buildAdminHeaders, updateAdminToken],
  );

  useEffect(() => {
    const storedToken = readStoredAdminToken();
    fetch('/api/auth/status', {
      headers: storedToken ? { 'X-Admin-Token': storedToken } : {},
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} on /api/auth/status`);
        }
        return (await res.json()) as AuthStatus;
      })
      .then((status) => {
        if (typeof status?.authRequired === 'boolean') {
          setAuthState(status);
          setAuthCheckError(null);
          setAuthLoaded(true);
          if (status.authRequired && !status.authenticated && storedToken) {
            updateAdminToken(null);
          }
          if (!status.authRequired || status.authenticated) {
            void refreshCookieStatus(storedToken);
          }
        } else {
          throw new Error('Unexpected response from /api/auth/status');
        }
      })
      .catch((err) => {
        setAuthCheckError((err as Error).message || 'Could not reach backend /api/auth/status.');
        setAuthLoaded(true);
      });
    void fetchModels(false);
    void fetchUsageSnapshot(true);
  }, [fetchModels, fetchUsageSnapshot, refreshCookieStatus, updateAdminToken]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchUsageSnapshot(false);
      }
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchUsageSnapshot]);

  useEffect(() => {
    void fetchUsageSnapshot(false);
  }, [activeView, fetchUsageSnapshot]);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
  }, [isDark]);

  function openInPlayground(preset: PresetKey, modelId?: string) {
    setLaunchSpec({ preset, model: modelId, nonce: Date.now() });
    setActiveView('playground');
  }

  async function handleSaveCookies(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (cookieMode === 'header' && !cookieHeader.trim()) return;
    if (cookieMode === 'pair' && !psid.trim()) return;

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
      const rawText = await res.text();
      let body: CookieStatus & {
        detail?: string;
        message?: string;
        error?: string;
        code?: string;
      } = {} as CookieStatus;
      try {
        body = JSON.parse(rawText);
      } catch {
        // Non-JSON response body
      }

      if (res.status === 401 && body.code !== 'GOOGLE_COOKIES_INVALID') {
        updateAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (!res.ok) {
        const errDetail =
          body.detail ||
          body.message ||
          body.error ||
          (rawText && !rawText.trim().startsWith('<')
            ? `HTTP ${res.status}: ${rawText.slice(0, 180)}`
            : `Backend returned HTTP ${res.status} on POST /api/admin/cookies. If deployed on Vercel, redeploy with the updated vercel.json.`);
        setFeedback({
          type: 'err',
          text: errDetail,
        });
        return;
      }
      setCookieHeader('');
      setPsid('');
      setPsidts('');
      setCookieStatus(body);
      void fetchModels(true);
      const count = body.availableModels?.length || 0;
      const destLabel =
        body.storageBackend === 'mongodb' || body.mongoConnected
          ? 'MongoDB encrypted store'
          : 'encrypted server disk';
      setFeedback({
        type: 'ok',
        text: `Validated session, saved to ${destLabel}, and discovered ${count} model options.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: `Network error while saving cookies: ${(err as Error).message || 'Failed to fetch'}`,
      });
    } finally {
      setSaving(false);
    }
  }

  async function handleRefreshCookiesSession() {
    if (refreshingSession) return;
    setRefreshingSession(true);
    setFeedback(null);

    try {
      const res = await fetch('/api/admin/cookies/refresh', {
        method: 'POST',
        headers: buildAdminHeaders(),
      });
      const body = (await res.json().catch(() => ({}))) as CookieStatus & {
        detail?: string;
        code?: string;
        rotated?: boolean;
      };
      if (res.status === 401 && body.code !== 'GOOGLE_COOKIES_INVALID') {
        updateAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (!res.ok) {
        setFeedback({
          type: 'err',
          text: body.detail || 'Google session refresh failed. Paste fresh cookies.',
        });
        return;
      }
      setCookieStatus(body);
      void fetchModels(true);
      setFeedback({
        type: 'ok',
        text: body.rotated
          ? 'Rotated Google cookies and verified SNlM0e keep-alive token.'
          : 'Verified active Google session cookies and refreshed keep-alive timestamp.',
      });
    } catch {
      setFeedback({ type: 'err', text: 'Network error while refreshing Google session.' });
    } finally {
      setRefreshingSession(false);
    }
  }

  async function handleClearCookies() {
    setFeedback(null);
    const res = await fetch('/api/admin/cookies', {
      method: 'DELETE',
      headers: buildAdminHeaders(),
    });
    if (res.status === 401) {
      updateAdminToken(null);
      setAuthState({ authRequired: true, authenticated: false });
      return;
    }
    if (res.ok) {
      setCookieStatus((await res.json()) as CookieStatus);
      void fetchModels(true);
      setFeedback({ type: 'ok', text: 'Cleared encrypted runtime cookies.' });
    }
  }

  async function handleSaveUsageLimits(e: FormEvent) {
    e.preventDefault();
    if (savingLimits) return;
    setSavingLimits(true);
    setUsageFeedback(null);

    try {
      const res = await fetch('/api/admin/usage/config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...buildAdminHeaders(),
        },
        body: JSON.stringify({
          enabled: limitsEnabled,
          rpmLimit: rpmLimitInput,
          rpdLimit: rpdLimitInput,
          tpmLimit: tpmLimitInput,
          tpdLimit: tpdLimitInput,
          modelLimits: modelLimitsInput,
        }),
      });
      if (res.status === 401) {
        updateAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (!res.ok) {
        const errBody = (await res.json().catch(() => ({}))) as { detail?: string };
        setUsageFeedback({
          type: 'err',
          text: errBody.detail || `Failed to save usage limits (HTTP ${res.status}).`,
        });
        return;
      }
      const nextSnap = (await res.json()) as UsageSnapshot;
      syncUsageFormFromSnapshot(nextSnap);
      void fetchModels(false);
      setUsageFeedback({
        type: 'ok',
        text: `Saved gateway & per-model usage limits to ${
          nextSnap.storageBackend === 'mongodb' ? 'MongoDB (usage_limits)' : 'server store'
        }.`,
      });
    } catch (err) {
      setUsageFeedback({
        type: 'err',
        text: `Network error saving usage limits: ${(err as Error).message}`,
      });
    } finally {
      setSavingLimits(false);
    }
  }

  async function handleResetUsageCounters() {
    if (resettingUsage) return;
    setResettingUsage(true);
    setUsageFeedback(null);

    try {
      const res = await fetch('/api/admin/usage/reset', {
        method: 'POST',
        headers: buildAdminHeaders(),
      });
      if (res.status === 401) {
        updateAdminToken(null);
        setAuthState({ authRequired: true, authenticated: false });
        return;
      }
      if (res.ok) {
        const nextSnap = (await res.json()) as UsageSnapshot;
        syncUsageFormFromSnapshot(nextSnap);
        void fetchModels(false);
        setUsageFeedback({
          type: 'ok',
          text: 'Reset all minute and daily usage counters.',
        });
      }
    } catch {
      setUsageFeedback({ type: 'err', text: 'Failed to reset usage counters.' });
    } finally {
      setResettingUsage(false);
    }
  }

  async function handleLogout() {
    await fetch('/api/logout', { method: 'POST', headers: buildAdminHeaders() });
    updateAdminToken(null);
    setCookieStatus(null);
    setCookieHeader('');
    setPsid('');
    setPsidts('');
    setFeedback(null);
    setAuthState({ authRequired: true, authenticated: false });
  }

  function handleLoginSuccess(token?: string) {
    const nextToken = token || null;
    updateAdminToken(nextToken);
    setAuthState({ authRequired: true, authenticated: true });
    void refreshCookieStatus(nextToken);
    void fetchUsageSnapshot();
  }

  function getAdminSnippet(tab: SnippetTab): string {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const sampleModel = models[0]?.id || 'gemini-2.5-flash';
    if (tab === 'multipart') {
      return `curl -X POST "${origin}/api/generate" \\
  -H "Authorization: Bearer YOUR_APP_PASSWORD" \\
  -F "prompt=Extract structured JSON from this image" \\
  -F "model=${sampleModel}" \\
  -F "thinking_mode=auto" \\
  -F "json_mode=true" \\
  -F "files=@document.jpg"`;
    }
    if (tab === 'openai') {
      return `from openai import OpenAI

client = OpenAI(base_url="${origin}/v1", api_key="YOUR_APP_PASSWORD")
resp = client.chat.completions.create(
    model="${sampleModel}",
    reasoning_effort="high",
    messages=[{"role": "user", "content": "Solve this step by step!"}],
)
print("Reasoning:", getattr(resp.choices[0].message, "reasoning_content", None))
print("Answer:", resp.choices[0].message.content)`;
    }
    if (tab === 'claude') {
      return `import anthropic

client = anthropic.Anthropic(base_url="${origin}", api_key="YOUR_APP_PASSWORD")
msg = client.messages.create(
    model="${sampleModel}",
    max_tokens=4096,
    thinking={"type": "enabled", "budget_tokens": 8192},
    messages=[{"role": "user", "content": "Hello from Anthropic SDK!"}],
)
for block in msg.content:
    print(block.type, getattr(block, "thinking", None) or getattr(block, "text", None))`;
    }
    return `curl -X POST "${origin}/v1beta/models/${sampleModel}:generateContent" \\
  -H "x-goog-api-key: YOUR_APP_PASSWORD" \\
  -H "Content-Type: application/json" \\
  -d '{"contents":[{"role":"user","parts":[{"text":"Hello Gemini Native!"}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"HIGH"}}}'`;
  }

  async function handleCopySnippet() {
    await navigator.clipboard.writeText(getAdminSnippet(snippetTab));
    setCopiedSnippet(true);
    setTimeout(() => setCopiedSnippet(false), 1500);
  }

  const isAdminLocked = authState.authRequired && !authState.authenticated;

  const statusLabel = !cookieStatus
    ? liveDiscovered
      ? `Session Active${accountSlot ? ` · /u/${accountSlot}` : ''}`
      : 'Admin Protected'
    : !cookieStatus.configured
      ? cookieStatus.mongoConnected
        ? 'MongoDB Ready · No Cookies Saved'
        : 'No Cookies Saved'
      : [
          cookieStatus.storageBackend === 'mongodb'
            ? 'MongoDB Store'
            : cookieStatus.source === 'admin_store'
              ? 'Encrypted Disk'
              : 'Env Fallback',
          cookieStatus.mode === 'header' ? 'Full Header' : 'Cookie Pair',
          cookieStatus.authUser ? `/u/${cookieStatus.authUser}` : null,
          cookieStatus.fingerprint ? `#${cookieStatus.fingerprint}` : null,
        ]
          .filter(Boolean)
          .join(' · ');

  const canSubmitCookies =
    !saving &&
    (cookieMode === 'header' ? cookieHeader.trim().length > 0 : Boolean(psid.trim()));

  const meta = VIEW_META[activeView];

  const gReqMin = usageSnapshot?.global.requestsThisMinute ?? 0;
  const gReqDay = usageSnapshot?.global.requestsToday ?? 0;
  const gTokMin = usageSnapshot?.global.tokensThisMinute ?? 0;
  const gTokDay = usageSnapshot?.global.tokensToday ?? 0;

  const rpmRatio = rpmLimitInput > 0 ? Math.min(1, gReqMin / rpmLimitInput) : 0;
  const rpdRatio = rpdLimitInput > 0 ? Math.min(1, gReqDay / rpdLimitInput) : 0;
  const tpmRatio = tpmLimitInput > 0 ? Math.min(1, gTokMin / tpmLimitInput) : 0;
  const tpdRatio = tpdLimitInput > 0 ? Math.min(1, gTokDay / tpdLimitInput) : 0;

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-50 text-slate-900 dark:bg-[#090D16] dark:text-slate-100">
      <TopBar
        activeView={activeView}
        onSelectView={setActiveView}
        primaryActionLabel={activeView === 'admin' ? 'Clear Cookies' : 'Refresh Models'}
        onPrimaryAction={() => {
          if (activeView === 'admin') {
            void handleClearCookies();
          } else {
            void fetchModels(true);
          }
        }}
        primaryActionDisabled={
          activeView === 'admin'
            ? isAdminLocked || cookieStatus?.source !== 'admin_store'
            : loadingModels
        }
      />

      <main className="mx-auto max-w-[1400px] space-y-5 px-4 py-4 pb-24 md:space-y-6 md:px-6 md:py-6 md:pb-8">
        {/* Workspace Toolbar Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4 md:gap-4 dark:border-slate-800">
          <div className="min-w-0">
            <h1 className="text-base font-semibold tracking-tight text-slate-900 sm:text-lg dark:text-white">
              {meta.title}
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">{meta.subtitle}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
              {statusLabel}
            </span>

            {authState.authRequired && authState.authenticated && (
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-red-400 hover:text-red-600 sm:min-h-0 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-300 dark:hover:text-red-400"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sign Out</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setIsDark((d) => !d)}
              className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 sm:min-h-0 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              <span>{isDark ? 'Light Mode' : 'Dark Mode'}</span>
            </button>
          </div>
        </div>

        {activeView === 'playground' && (
          <PlaygroundView
            authState={authState}
            adminToken={adminToken}
            models={models}
            liveDiscovered={liveDiscovered}
            loadingModels={loadingModels}
            onRefreshModels={() => void fetchModels(true)}
            onUsageUpdated={() => {
              void fetchUsageSnapshot();
              void fetchModels(false);
            }}
            launchSpec={launchSpec}
            clearSignal={0}
            apiKeyInput={apiKeyInput}
            onApiKeyChange={setApiKeyInput}
          />
        )}

        {activeView === 'models' && (
          <ModelsView
            models={models}
            liveDiscovered={liveDiscovered}
            accountSlot={accountSlot}
            loading={loadingModels}
            usageSnapshot={usageSnapshot}
            onRefresh={() => void fetchModels(true)}
            onTestModel={(preset, modelId) => openInPlayground(preset, modelId)}
          />
        )}

        {activeView === 'docs' && (
          <DocsView onOpenInPlayground={(preset) => openInPlayground(preset)} />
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
              {authCheckError && (
                <div className="rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-xs text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200">
                  <strong>Backend API connection error ({authCheckError}).</strong> If deployed on
                  Vercel, ensure you redeploy the latest commit so{' '}
                  <code className="font-mono">/api/*</code> routes to the Python serverless backend.
                </div>
              )}

              {authLoaded && !authCheckError && !authState.authRequired && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/40 dark:text-amber-200">
                  <strong>APP_PASSWORD is not set.</strong> Set{' '}
                  <code className="font-mono">APP_PASSWORD</code> in your host environment
                  variables to lock Cookie Admin and require API key authentication.
                </div>
              )}

              <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-[#111827]">
                <div className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
                      <KeyRound className="h-4 w-4" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                        Google Session Cookies
                      </h2>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Live-validated against Gemini, rotated automatically, and encrypted in
                        MongoDB or local disk.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-slate-600 dark:text-slate-300">
                      <ShieldCheck
                        className={`h-4 w-4 shrink-0 ${
                          cookieStatus?.configured
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-slate-400'
                        }`}
                      />
                      <span>{statusLabel}</span>
                    </div>

                    {cookieStatus?.configured && (
                      <button
                        type="button"
                        onClick={() => void handleRefreshCookiesSession()}
                        disabled={refreshingSession}
                        className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-emerald-500 hover:text-emerald-700 disabled:opacity-50 sm:min-h-0 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${refreshingSession ? 'animate-spin' : ''}`}
                        />
                        <span>{refreshingSession ? 'Refreshing...' : 'Refresh Session'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* MongoDB Connection Status Row */}
                <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs dark:border-slate-800 dark:bg-[#090D16]">
                  <div className="flex items-center gap-2">
                    <Database
                      className={`h-3.5 w-3.5 shrink-0 ${
                        cookieStatus?.mongoConnected
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : cookieStatus?.mongoConfigured
                            ? 'text-red-500 dark:text-red-400'
                            : 'text-slate-400'
                      }`}
                    />
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      Database Persistence:
                    </span>
                    <span
                      className={`font-mono ${
                        cookieStatus?.mongoConnected
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : cookieStatus?.mongoConfigured
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      {cookieStatus?.mongoConnected
                        ? 'MongoDB Connected (Encrypted cookie_sessions & usage_limits)'
                        : cookieStatus?.mongoConfigured
                          ? 'MongoDB Unreachable · Using Local Encrypted File Fallback'
                          : 'Local Encrypted File Store (Set MONGODB_URI for MongoDB Atlas)'}
                    </span>
                  </div>
                  {cookieStatus?.lastRefreshedAt && (
                    <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                      Last keep-alive: {new Date(cookieStatus.lastRefreshedAt).toLocaleString()}
                    </span>
                  )}
                </div>

                {cookieStatus?.mongoConfigured &&
                  !cookieStatus?.mongoConnected &&
                  cookieStatus?.mongoError && (
                    <div className="mb-4 rounded-lg border border-red-300 bg-red-50/90 px-3.5 py-2.5 text-xs text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200">
                      <strong>MongoDB connection error:</strong>{' '}
                      <span className="font-mono">{cookieStatus.mongoError}</span>. Verify{' '}
                      <code className="font-mono">MONGODB_URI</code> and Atlas IP network access
                      (`0.0.0.0/0` for Vercel serverless).
                    </div>
                  )}

                {cookieStatus?.ephemeralStorage && (
                  <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50/90 px-3.5 py-2.5 text-xs leading-relaxed text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-200">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong>Vercel Serverless Storage Notice</strong>
                      <span className="font-mono text-[11px] font-semibold">
                        Vercel Env Fallback:{' '}
                        {cookieStatus.envFallbackConfigured ? 'Configured' : 'Not Configured'}
                      </span>
                    </div>
                    <p className="mt-1">
                      Cookies saved without <code className="font-mono">MONGODB_URI</code> live in
                      temporary <code className="font-mono">/tmp</code> storage and reset on cold
                      starts. Set <code className="font-mono">MONGODB_URI</code> (MongoDB Atlas) in
                      Vercel Environment Variables so cookies and usage quotas persist permanently.
                    </p>
                  </div>
                )}

                <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-[#090D16] dark:text-slate-300">
                  <strong>Prevent fast cookie expiration (Chrome / Edge DBSC):</strong> Cookies
                  copied from a regular Chrome or Edge profile expire rapidly because active
                  browsing rotates device-bound tokens. Open a fresh{' '}
                  <strong>Chrome Incognito</strong> or <strong>Firefox Private</strong> window, sign
                  in to <code className="font-mono">gemini.google.com</code>, copy the{' '}
                  <code className="font-mono">Cookie</code> header from{' '}
                  <code className="font-mono">otAQ7b</code>, and{' '}
                  <strong>close the private window without clicking Sign Out</strong>.
                </div>

                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div className="inline-flex max-w-full overflow-x-auto rounded-lg bg-slate-100 p-1 dark:bg-[#090D16]">
                    <button
                      type="button"
                      onClick={() => setCookieMode('header')}
                      className={`min-h-[40px] whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors sm:min-h-0 ${
                        cookieMode === 'header'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1E293B] dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                      }`}
                    >
                      Full Cookie Header (Recommended)
                    </button>
                    <button
                      type="button"
                      onClick={() => setCookieMode('pair')}
                      className={`min-h-[40px] whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors sm:min-h-0 ${
                        cookieMode === 'pair'
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1E293B] dark:text-white'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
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
                        <code className="font-mono">otAQ7b</code> Cookie header)
                      </label>
                      <textarea
                        id="cookie-header-input"
                        rows={4}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        value={cookieHeader}
                        onChange={(e) => setCookieHeader(e.target.value)}
                        placeholder="Paste full Cookie header: __Secure-1PSID=...; __Secure-1PSIDTS=...; NID=..."
                        required
                        className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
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
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={psid}
                          onChange={(e) => setPsid(e.target.value)}
                          placeholder="Paste __Secure-1PSID cookie value"
                          required
                          className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-sm text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="psidts-input"
                          className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
                        >
                          __Secure-1PSIDTS (Optional if rotated dynamically)
                        </label>
                        <input
                          id="psidts-input"
                          type="password"
                          autoComplete="off"
                          autoCapitalize="none"
                          autoCorrect="off"
                          spellCheck={false}
                          value={psidts}
                          onChange={(e) => setPsidts(e.target.value)}
                          placeholder="Paste __Secure-1PSIDTS cookie value (or leave blank to auto-rotate)"
                          className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-sm text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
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
                      className="min-h-[44px] w-full max-w-xs rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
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
                      className="min-h-[44px] w-full rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto dark:bg-emerald-600 dark:hover:bg-emerald-500"
                    >
                      {saving ? 'Validating & Encrypting...' : 'Save & Validate Cookies'}
                    </button>
                  </div>
                </form>
              </section>

              {/* Gateway Rate Limits & Per-Model Usage Quotas */}
              <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-[#111827]">
                <div className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
                  <div className="flex items-start gap-2.5">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
                      <Activity className="h-4 w-4" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                        Gateway Rate Limits &amp; Per-Model Usage Quotas
                      </h2>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Persisted in MongoDB (<code className="font-mono">usage_limits</code>) with{' '}
                        <code className="font-mono">X-RateLimit-*</code> headers and HTTP{' '}
                        <code className="font-mono">429</code> enforcement.
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void fetchUsageSnapshot()}
                      className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 sm:min-h-0 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>Refresh Usage</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleResetUsageCounters()}
                      disabled={resettingUsage}
                      className="inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:border-amber-500 hover:text-amber-700 disabled:opacity-50 sm:min-h-0 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200 dark:hover:border-amber-500 dark:hover:text-amber-400"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{resettingUsage ? 'Resetting...' : 'Reset Counters'}</span>
                    </button>
                  </div>
                </div>

                {/* Global Quota Utilization Bars */}
                <div className="mb-5 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#090D16]">
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>Requests / Min (RPM)</span>
                      <span className="font-mono tabular-nums">
                        {usageSnapshot?.window.minuteResetSeconds ?? 60}s reset
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-900 dark:text-white">
                      {gReqMin.toLocaleString()} /{' '}
                      {rpmLimitInput > 0 ? rpmLimitInput.toLocaleString() : '∞'}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full transition-all ${getBarColorClass(rpmRatio)}`}
                        style={{ width: `${Math.max(2, Math.round(rpmRatio * 100))}%` }}
                      />
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#090D16]">
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>Requests / Day (RPD)</span>
                      <span className="font-mono tabular-nums">
                        {usageSnapshot?.window.currentDayUtc || 'UTC'}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-900 dark:text-white">
                      {gReqDay.toLocaleString()} /{' '}
                      {rpdLimitInput > 0 ? rpdLimitInput.toLocaleString() : '∞'}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full transition-all ${getBarColorClass(rpdRatio)}`}
                        style={{ width: `${Math.max(2, Math.round(rpdRatio * 100))}%` }}
                      />
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#090D16]">
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>Tokens / Min (TPM)</span>
                      <span className="font-mono tabular-nums">
                        {Math.round(tpmRatio * 100)}%
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-900 dark:text-white">
                      {gTokMin.toLocaleString()} /{' '}
                      {tpmLimitInput > 0 ? tpmLimitInput.toLocaleString() : '∞'}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full transition-all ${getBarColorClass(tpmRatio)}`}
                        style={{ width: `${Math.max(2, Math.round(tpmRatio * 100))}%` }}
                      />
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-[#090D16]">
                    <div className="flex items-center justify-between text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      <span>Tokens / Day (TPD)</span>
                      <span className="font-mono tabular-nums">
                        {Math.round(tpdRatio * 100)}%
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-sm font-bold tabular-nums text-slate-900 dark:text-white">
                      {gTokDay.toLocaleString()} /{' '}
                      {tpdLimitInput > 0 ? tpdLimitInput.toLocaleString() : '∞'}
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full transition-all ${getBarColorClass(tpdRatio)}`}
                        style={{ width: `${Math.max(2, Math.round(tpdRatio * 100))}%` }}
                      />
                    </div>
                  </div>
                </div>

                <form onSubmit={handleSaveUsageLimits} className="space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs dark:border-slate-800 dark:bg-[#090D16]">
                    <label className="flex cursor-pointer items-center gap-2 font-medium text-slate-800 dark:text-slate-200">
                      <input
                        type="checkbox"
                        checked={limitsEnabled}
                        onChange={(e) => setLimitsEnabled(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-300 text-emerald-600"
                      />
                      <span>
                        Enforce HTTP 429 Rate Limits when quotas are reached (uncheck to track
                        usage without blocking requests)
                      </span>
                    </label>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Store: {usageSnapshot?.storageBackend === 'mongodb' ? 'MongoDB' : 'Local File'}
                    </span>
                  </div>

                  {/* Global Gateway Limits Inputs */}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Global RPM Limit (0 = ∞)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={rpmLimitInput}
                        onChange={(e) => setRpmLimitInput(Math.max(0, Number(e.target.value) || 0))}
                        className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Global Daily Requests (RPD)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={rpdLimitInput}
                        onChange={(e) => setRpdLimitInput(Math.max(0, Number(e.target.value) || 0))}
                        className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Global Tokens / Min (TPM)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step={1000}
                        value={tpmLimitInput}
                        onChange={(e) => setTpmLimitInput(Math.max(0, Number(e.target.value) || 0))}
                        className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Global Tokens / Day (TPD)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step={10000}
                        value={tpdLimitInput}
                        onChange={(e) => setTpdLimitInput(Math.max(0, Number(e.target.value) || 0))}
                        className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 font-mono text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                      />
                    </div>
                  </div>

                  {/* Per-Model Quotas & Live Usage Table */}
                  <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-[#090D16] dark:text-slate-400">
                        <tr>
                          <th className="px-3.5 py-2.5 font-semibold">Model ID</th>
                          <th className="px-3 py-2.5 font-semibold">Daily Usage &amp; Quota Bar</th>
                          <th className="px-3 py-2.5 font-semibold">Tokens Today</th>
                          <th className="px-3 py-2.5 font-semibold">RPM Limit</th>
                          <th className="px-3.5 py-2.5 font-semibold">Daily RPD Limit</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-mono dark:divide-slate-800">
                        {models.map((m) => {
                          const mMetrics = usageSnapshot?.models?.[m.id] || m.usage;
                          const rule = modelLimitsInput[m.id] || {
                            rpmLimit: mMetrics?.rpmLimit ?? 30,
                            rpdLimit: mMetrics?.rpdLimit ?? 500,
                          };
                          const usedDay = mMetrics?.requestsToday ?? 0;
                          const usedMin = mMetrics?.requestsThisMinute ?? 0;
                          const tokDay = mMetrics?.totalTokensToday ?? 0;
                          const ratio =
                            rule.rpdLimit > 0 ? Math.min(1, usedDay / rule.rpdLimit) : 0;

                          return (
                            <tr key={m.id}>
                              <td className="px-3.5 py-2.5">
                                <div className="font-semibold text-slate-900 dark:text-slate-100">
                                  {m.id}
                                </div>
                                <div className="font-sans text-[11px] text-slate-500 dark:text-slate-400">
                                  {m.displayName}
                                </div>
                              </td>
                              <td className="min-w-[180px] px-3 py-2.5 tabular-nums">
                                <div className="flex items-center justify-between text-[11px]">
                                  <span>
                                    {usedDay} / {rule.rpdLimit > 0 ? rule.rpdLimit : '∞'} day
                                  </span>
                                  <span className="text-slate-500 dark:text-slate-400">
                                    RPM: {usedMin}/{rule.rpmLimit > 0 ? rule.rpmLimit : '∞'}
                                  </span>
                                </div>
                                <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                                  <div
                                    className={`h-full transition-all ${getBarColorClass(ratio)}`}
                                    style={{ width: `${Math.max(2, Math.round(ratio * 100))}%` }}
                                  />
                                </div>
                              </td>
                              <td className="px-3 py-2.5 tabular-nums text-slate-700 dark:text-slate-300">
                                <div>{tokDay.toLocaleString()} tok</div>
                                {mMetrics?.reasoningTokensToday ? (
                                  <div className="text-[10px] text-indigo-600 dark:text-indigo-400">
                                    ({mMetrics.reasoningTokensToday.toLocaleString()} thinking)
                                  </div>
                                ) : null}
                              </td>
                              <td className="px-3 py-2.5">
                                <input
                                  type="number"
                                  min={0}
                                  aria-label={`${m.id} RPM limit`}
                                  value={rule.rpmLimit}
                                  onChange={(e) => {
                                    const val = Math.max(0, Number(e.target.value) || 0);
                                    setModelLimitsInput((prev) => ({
                                      ...prev,
                                      [m.id]: { ...rule, rpmLimit: val },
                                    }));
                                  }}
                                  className="w-24 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                                />
                              </td>
                              <td className="px-3.5 py-2.5">
                                <input
                                  type="number"
                                  min={0}
                                  aria-label={`${m.id} daily RPD limit`}
                                  value={rule.rpdLimit}
                                  onChange={(e) => {
                                    const val = Math.max(0, Number(e.target.value) || 0);
                                    setModelLimitsInput((prev) => ({
                                      ...prev,
                                      [m.id]: { ...rule, rpdLimit: val },
                                    }));
                                  }}
                                  className="w-28 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs tabular-nums text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
                                />
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>

                  {usageFeedback && (
                    <div
                      role={usageFeedback.type === 'err' ? 'alert' : 'status'}
                      className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                        usageFeedback.type === 'err'
                          ? 'border-red-200 bg-red-50 text-red-700 dark:border-red-900/70 dark:bg-red-950/60 dark:text-red-300'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/60 dark:text-emerald-300'
                      }`}
                    >
                      {usageFeedback.text}
                    </div>
                  )}

                  <div className="flex items-center justify-end gap-3">
                    <button
                      type="submit"
                      disabled={savingLimits}
                      className="min-h-[44px] w-full rounded-lg bg-emerald-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:opacity-50 sm:w-auto dark:bg-emerald-600 dark:hover:bg-emerald-500"
                    >
                      {savingLimits ? 'Saving Limits...' : 'Save Usage Limits'}
                    </button>
                  </div>
                </form>
              </section>

              <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-6 dark:border-slate-800 dark:bg-[#111827]">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
                      Quick Protocol Snippets
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Call Multipart, OpenAI, Claude, or Gemini Native endpoints with your{' '}
                      <code className="font-mono">APP_PASSWORD</code>.
                    </p>
                  </div>

                  <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1 dark:bg-[#090D16]">
                    {(
                      [
                        ['openai', 'OpenAI SDK'],
                        ['claude', 'Claude SDK'],
                        ['gemini', 'Gemini Native'],
                        ['multipart', 'Multipart cURL'],
                      ] as Array<[SnippetTab, string]>
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setSnippetTab(key)}
                        className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors sm:min-h-0 ${
                          snippetTab === key
                            ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1E293B] dark:text-white'
                            : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <pre className="overflow-x-auto rounded-lg border border-slate-200 bg-slate-50 p-4 font-mono text-xs text-slate-800 dark:border-slate-800 dark:bg-[#090D16] dark:text-slate-200">
                  {getAdminSnippet(snippetTab)}
                </pre>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    Every request across all 4 protocols runs in temporary mode and deletes the chat
                    in <code className="font-mono">finally</code>.
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopySnippet()}
                    className={`inline-flex min-h-[40px] items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors sm:min-h-0 ${
                      copiedSnippet
                        ? 'bg-emerald-700 text-white'
                        : 'border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200'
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

      <MobileNavBar activeView={activeView} onSelectView={setActiveView} />
    </div>
  );
}
