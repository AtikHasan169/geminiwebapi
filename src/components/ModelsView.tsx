import { useMemo, useState } from 'react';
import { Check, Copy, Play, RefreshCw, Search } from 'lucide-react';
import { SyntaxCodeBlock } from './SyntaxCodeBlock.tsx';
import type { PresetKey, PublicModelInfo, UsageSnapshot } from '../types.ts';

interface ModelsViewProps {
  models: PublicModelInfo[];
  liveDiscovered: boolean;
  accountSlot: string;
  loading: boolean;
  usageSnapshot: UsageSnapshot | null;
  onRefresh: () => void;
  onTestModel: (preset: PresetKey, modelId: string) => void;
}

type CategoryFilter = 'all' | 'flash' | 'pro' | 'thinking' | 'research';
type SchemaTab = 'gateway' | 'openai' | 'claude' | 'gemini';

function getQuotaBarColor(ratio: number): string {
  if (ratio >= 0.95) return 'bg-red-600 dark:bg-red-500';
  if (ratio >= 0.75) return 'bg-amber-500';
  return 'bg-emerald-600 dark:bg-emerald-500';
}

export function ModelsView({
  models,
  liveDiscovered,
  accountSlot,
  loading,
  usageSnapshot,
  onRefresh,
  onTestModel,
}: ModelsViewProps) {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [schemaTab, setSchemaTab] = useState<SchemaTab>('gateway');
  const [copiedSchema, setCopiedSchema] = useState(false);

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (filter !== 'all' && m.category !== filter) return false;
      if (!q) return true;
      return `${m.id} ${m.displayName} ${m.upstreamModelId || ''} ${m.description || ''}`
        .toLowerCase()
        .includes(q);
    });
  }, [models, filter, query]);

  const schemaJson = useMemo(() => {
    const defaultModel = models[0]?.id || 'gemini-2.5-flash';
    if (schemaTab === 'gateway') {
      return JSON.stringify(
        {
          models,
          liveDiscovered,
          accountSlot,
          defaultModel,
          usage: usageSnapshot || undefined,
        },
        null,
        2,
      );
    }
    if (schemaTab === 'openai') {
      return JSON.stringify(
        {
          object: 'list',
          data: models.map((m) => ({
            id: m.id,
            object: 'model',
            owned_by: 'google-gemini-web',
          })),
        },
        null,
        2,
      );
    }
    if (schemaTab === 'claude') {
      return JSON.stringify(
        {
          data: models.map((m) => ({
            id: m.id,
            display_name: m.displayName,
            type: 'model',
          })),
          has_more: false,
          first_id: defaultModel,
          last_id: models[models.length - 1]?.id || defaultModel,
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        models: models.map((m) => ({
          name: `models/${m.id}`,
          version: '1.0',
          displayName: m.displayName,
          description: m.description || '',
          supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
        })),
      },
      null,
      2,
    );
  }, [schemaTab, models, liveDiscovered, accountSlot, usageSnapshot]);

  async function handleCopySchema() {
    await navigator.clipboard.writeText(schemaJson);
    setCopiedSchema(true);
    setTimeout(() => setCopiedSchema(false), 1400);
  }

  const liveCount = models.filter((m) => m.liveDiscovered).length;
  const globalReqToday = usageSnapshot?.global.requestsToday ?? 0;
  const globalRpdLimit = usageSnapshot?.config.rpdLimit ?? 1500;
  const globalTokensToday = usageSnapshot?.global.tokensToday ?? 0;
  const globalTpdLimit = usageSnapshot?.config.tpdLimit ?? 2_000_000;
  const globalReqRatio =
    globalRpdLimit > 0 ? Math.min(1, globalReqToday / globalRpdLimit) : 0;

  return (
    <div className="space-y-6">
      {/* KPI Overview Strip */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Real Gemini Web Models
          </div>
          <div className="mt-1 font-mono text-2xl font-bold tabular-nums text-slate-900 dark:text-white">
            {models.length}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {liveCount > 0 ? `${liveCount} live account RPC · ` : ''}
            {models.length - liveCount} Gemini Web catalog IDs (0 dummy models)
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500 dark:text-slate-400">
            <span>Gateway Daily Quota Usage</span>
            <span className="font-mono tabular-nums">
              {usageSnapshot?.config.enabled === false ? 'Monitoring Only' : '429 Enforced'}
            </span>
          </div>
          <div className="mt-1 font-mono text-xl font-bold tabular-nums text-slate-900 dark:text-white">
            {globalReqToday.toLocaleString()} /{' '}
            {globalRpdLimit > 0 ? globalRpdLimit.toLocaleString() : '∞'} req
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
            <div
              className={`h-full transition-all ${getQuotaBarColor(globalReqRatio)}`}
              style={{ width: `${Math.max(2, Math.round(globalReqRatio * 100))}%` }}
            />
          </div>
          <div className="mt-1.5 flex items-center justify-between font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
            <span>
              RPM: {usageSnapshot?.global.requestsThisMinute ?? 0}/
              {usageSnapshot?.config.rpmLimit || '∞'}
            </span>
            <span>
              Tokens: {globalTokensToday.toLocaleString()}/
              {globalTpdLimit > 0 ? `${Math.round(globalTpdLimit / 1000)}k` : '∞'}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-[#111827]">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Thinking Modes &amp; Source
          </div>
          <div className="mt-1 font-mono text-sm font-bold text-emerald-600 dark:text-emerald-400">
            off · auto · minimal · low · medium · high
          </div>
          <div className="mt-1 font-mono text-xs text-slate-500 dark:text-slate-400">
            {liveDiscovered ? 'Live Account otAQ7b RPC' : 'Gemini Web Hex Catalog'} ·{' '}
            {accountSlot ? `/u/${accountSlot}` : '/app'}
          </div>
        </div>
      </div>

      {/* Filter & Model Table */}
      <section className="rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex flex-col gap-3 border-b border-slate-200 px-4 py-3.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-5 dark:border-slate-800">
          <div className="flex items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1 dark:bg-[#090D16]">
            {(
              [
                ['all', 'All'],
                ['flash', 'Flash'],
                ['pro', 'Pro'],
                ['thinking', 'Thinking'],
                ['research', 'Research'],
              ] as Array<[CategoryFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`min-h-[38px] shrink-0 whitespace-nowrap rounded-md px-3 py-1 text-xs font-semibold transition-colors sm:min-h-0 sm:py-1 ${
                  filter === key
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1E293B] dark:text-white'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex w-full items-center gap-2 sm:w-auto">
            <div className="relative flex-1 sm:flex-initial">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter model ID or hex..."
                className="min-h-[40px] w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-3 pl-8 text-xs text-slate-900 outline-none focus:border-emerald-500 sm:min-h-0 sm:w-52 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
              />
            </div>

            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50 sm:min-h-0 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {loading && models.length === 0 ? (
          <div className="space-y-3 p-5">
            <div className="h-9 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            <div className="h-9 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
            <div className="h-9 animate-pulse rounded bg-slate-100 dark:bg-slate-800" />
          </div>
        ) : filteredModels.length === 0 ? (
          <div className="py-10 text-center text-xs text-slate-500 dark:text-slate-400">
            No models matched your current filter. Try clearing the search box.
          </div>
        ) : (
          <>
            {/* Mobile Stacked Cards */}
            <div className="divide-y divide-slate-100 md:hidden dark:divide-slate-800">
              {filteredModels.map((model) => {
                const mUsage =
                  model.usage || usageSnapshot?.models?.[model.id];
                const reqToday = mUsage?.requestsToday ?? 0;
                const rpdLimit =
                  mUsage?.rpdLimit ??
                  (model.category === 'research'
                    ? 50
                    : model.category === 'pro' || model.category === 'thinking'
                      ? 150
                      : 500);
                const reqMin = mUsage?.requestsThisMinute ?? 0;
                const rpmLimit =
                  mUsage?.rpmLimit ??
                  (model.category === 'research'
                    ? 5
                    : model.category === 'pro' || model.category === 'thinking'
                      ? 15
                      : 30);
                const tokToday = mUsage?.totalTokensToday ?? 0;
                const ratio = rpdLimit > 0 ? Math.min(1, reqToday / rpdLimit) : 0;

                return (
                  <div key={model.id} className="space-y-2.5 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate font-mono text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {model.id}
                        </div>
                        <div className="mt-0.5 text-xs font-medium text-slate-700 dark:text-slate-300">
                          {model.displayName}
                        </div>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] uppercase text-slate-500 dark:text-slate-400">
                        {model.category}
                      </span>
                    </div>
                    {model.description && (
                      <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                        {model.description}
                      </p>
                    )}
                    <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      {model.liveDiscovered ? 'Live Account RPC' : 'Gemini Web Catalog'}
                      {model.upstreamModelId ? ` · hex=${model.upstreamModelId}` : ''}
                      {model.modelNumber !== undefined ? ` · #${model.modelNumber}` : ''}
                      {model.thinkingModes?.length
                        ? ` · thinking=[${model.thinkingModes.join(', ')}]`
                        : ''}
                    </div>

                    {/* Mobile Usage & Quota Progress Bar */}
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-[#090D16]">
                      <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">
                          Daily: {reqToday} / {rpdLimit > 0 ? rpdLimit : '∞'} req
                        </span>
                        <span className="text-slate-500 dark:text-slate-400">
                          RPM: {reqMin}/{rpmLimit > 0 ? rpmLimit : '∞'} · {tokToday.toLocaleString()} tok
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                        <div
                          className={`h-full transition-all ${getQuotaBarColor(ratio)}`}
                          style={{ width: `${Math.max(2, Math.round(ratio * 100))}%` }}
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-2 pt-1 sm:grid-cols-4">
                      <button
                        type="button"
                        onClick={() => onTestModel('multipart', model.id)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-xs font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                      >
                        <Play className="h-3 w-3" />
                        <span>Multipart</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onTestModel('openai', model.id)}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-xs font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                      >
                        OpenAI
                      </button>
                      <button
                        type="button"
                        onClick={() => onTestModel('claude', model.id)}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-xs font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                      >
                        Claude
                      </button>
                      <button
                        type="button"
                        onClick={() => onTestModel('gemini', model.id)}
                        className="inline-flex min-h-[44px] items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-2 py-2 text-xs font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                      >
                        Gemini
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table */}
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-[#090D16] dark:text-slate-400">
                  <tr>
                    <th className="px-5 py-3 font-semibold">Model ID</th>
                    <th className="px-4 py-3 font-semibold">Display Name &amp; Upstream ID</th>
                    <th className="px-4 py-3 font-semibold">Thinking Modes &amp; Source</th>
                    <th className="px-4 py-3 font-semibold">Usage &amp; Quota</th>
                    <th className="px-5 py-3 text-right font-semibold">Test In Studio</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredModels.map((model) => {
                    const mUsage =
                      model.usage || usageSnapshot?.models?.[model.id];
                    const reqToday = mUsage?.requestsToday ?? 0;
                    const rpdLimit =
                      mUsage?.rpdLimit ??
                      (model.category === 'research'
                        ? 50
                        : model.category === 'pro' || model.category === 'thinking'
                          ? 150
                          : 500);
                    const reqMin = mUsage?.requestsThisMinute ?? 0;
                    const rpmLimit =
                      mUsage?.rpmLimit ??
                      (model.category === 'research'
                        ? 5
                        : model.category === 'pro' || model.category === 'thinking'
                          ? 15
                          : 30);
                    const tokToday = mUsage?.totalTokensToday ?? 0;
                    const ratio = rpdLimit > 0 ? Math.min(1, reqToday / rpdLimit) : 0;

                    return (
                      <tr
                        key={model.id}
                        className="transition-colors hover:bg-slate-50/70 dark:hover:bg-slate-800/30"
                      >
                        <td className="px-5 py-3 font-mono font-semibold text-slate-900 dark:text-slate-100">
                          <div>{model.id}</div>
                          {model.upstreamModelId && (
                            <div className="mt-0.5 text-[11px] font-normal text-slate-500 dark:text-slate-400">
                              hex: {model.upstreamModelId}
                              {model.modelNumber !== undefined ? ` · #${model.modelNumber}` : ''}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-800 dark:text-slate-200">
                            {model.displayName}
                          </div>
                          {model.description && (
                            <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                              {model.description}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                          <div className="font-sans text-xs font-medium text-slate-800 dark:text-slate-200">
                            {model.liveDiscovered ? 'Live Account RPC' : 'Gemini Web Catalog'} ·{' '}
                            <span className="uppercase">{model.category}</span>
                          </div>
                          <div className="mt-0.5">
                            modes: {(model.thinkingModes || ['auto', 'high']).join(' | ')} (default:{' '}
                            {model.defaultThinkingMode || 'auto'})
                          </div>
                        </td>
                        <td className="min-w-[210px] px-4 py-3 font-mono text-[11px] tabular-nums">
                          <div className="flex items-center justify-between text-slate-800 dark:text-slate-200">
                            <span className="font-semibold">
                              {reqToday} / {rpdLimit > 0 ? rpdLimit : '∞'} day
                            </span>
                            <span className="text-slate-500 dark:text-slate-400">
                              {rpdLimit > 0 ? `${Math.round(ratio * 100)}%` : 'Unlimited'}
                            </span>
                          </div>
                          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                            <div
                              className={`h-full transition-all ${getQuotaBarColor(ratio)}`}
                              style={{ width: `${Math.max(2, Math.round(ratio * 100))}%` }}
                            />
                          </div>
                          <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                            <span>
                              RPM: {reqMin}/{rpmLimit > 0 ? rpmLimit : '∞'}
                            </span>
                            <span>{tokToday.toLocaleString()} tok today</span>
                          </div>
                        </td>
                        <td className="px-5 py-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onTestModel('multipart', model.id)}
                              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                            >
                              <Play className="h-3 w-3" />
                              <span>Multipart</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => onTestModel('openai', model.id)}
                              className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                            >
                              OpenAI
                            </button>
                            <button
                              type="button"
                              onClick={() => onTestModel('claude', model.id)}
                              className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                            >
                              Claude
                            </button>
                            <button
                              type="button"
                              onClick={() => onTestModel('gemini', model.id)}
                              className="whitespace-nowrap rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-emerald-500 hover:text-emerald-700 dark:border-slate-700 dark:bg-[#070B12] dark:text-slate-200 dark:hover:border-emerald-500 dark:hover:text-emerald-400"
                            >
                              Gemini
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* Protocol Registry Schemas */}
      <section className="rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-[#111827]">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
              Endpoint Model List Schemas
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Inspect exact JSON payloads served by each protocol&apos;s models endpoint
            </p>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
            <div className="flex max-w-full items-center gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1 dark:bg-[#090D16]">
              {(
                [
                  ['gateway', 'GET /api/models'],
                  ['openai', 'GET /v1/models'],
                  ['claude', 'GET /claude/v1/models'],
                  ['gemini', 'GET /v1beta/models'],
                ] as Array<[SchemaTab, string]>
              ).map(([tabKey, label]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setSchemaTab(tabKey)}
                  className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 font-mono text-[11px] font-semibold transition-colors sm:min-h-0 ${
                    schemaTab === tabKey
                      ? 'bg-white text-slate-900 shadow-xs dark:bg-[#1E293B] dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-slate-400'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => void handleCopySchema()}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 sm:min-h-0 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-200"
            >
              {copiedSchema ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
              <span>{copiedSchema ? 'Copied' : 'Copy JSON'}</span>
            </button>
          </div>
        </div>

        <SyntaxCodeBlock
          code={schemaJson}
          mode="json"
          wrap={true}
          maxHeightClass="max-h-[340px]"
          ariaLabel="Endpoint model list schema JSON"
        />
      </section>
    </div>
  );
}
