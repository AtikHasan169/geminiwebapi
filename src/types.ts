export type StudioView = 'playground' | 'models' | 'docs' | 'admin' | 'deploy';

export type ApiProtocol = 'multipart' | 'openai' | 'claude' | 'gemini';

export type ThinkingMode = 'off' | 'auto' | 'minimal' | 'low' | 'medium' | 'high';

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface ModelLimitRule {
  rpmLimit: number;
  rpdLimit: number;
}

export interface UsageLimitsConfig {
  enabled: boolean;
  rpmLimit: number;
  rpdLimit: number;
  tpmLimit: number;
  tpdLimit: number;
  modelLimits: Record<string, ModelLimitRule>;
}

export interface ModelUsageMetrics {
  modelId: string;
  requestsThisMinute: number;
  requestsToday: number;
  rpmLimit: number;
  rpdLimit: number;
  promptTokensToday: number;
  completionTokensToday: number;
  reasoningTokensToday: number;
  totalTokensToday: number;
  totalRequestsAllTime: number;
  lastUsedAt: string | null;
}

export interface UsageSnapshot {
  config: UsageLimitsConfig;
  storageBackend: 'mongodb' | 'file';
  updatedAt: string | null;
  window: {
    currentDayUtc: string;
    minuteResetSeconds: number;
    dayResetSeconds: number;
  };
  global: {
    requestsThisMinute: number;
    requestsToday: number;
    tokensThisMinute: number;
    tokensToday: number;
    totalRequestsAllTime: number;
  };
  models: Record<string, ModelUsageMetrics>;
}

export interface PublicModelInfo {
  id: string;
  displayName: string;
  category: 'pro' | 'flash' | 'thinking' | 'research' | 'other';
  supportsThinking: boolean;
  thinkingModes?: ThinkingMode[];
  defaultThinkingMode?: ThinkingMode;
  upstreamModelId?: string;
  modelNumber?: number;
  liveDiscovered?: boolean;
  supportsVision?: boolean;
  protocols?: ApiProtocol[];
  isAvailable?: boolean;
  isAlias?: boolean;
  description?: string;
  usage?: ModelUsageMetrics;
}

export interface ModelsResponse {
  models: PublicModelInfo[];
  liveDiscovered: boolean;
  accountSlot?: string;
  defaultModel?: string;
  thinkingModes?: Array<{
    id: ThinkingMode;
    label: string;
    description: string;
    upstreamFlag: number;
  }>;
  usage?: UsageSnapshot;
}

export interface CookieStatus {
  configured: boolean;
  source: 'admin_store' | 'env' | 'none';
  storageBackend?: 'mongodb' | 'file' | 'env' | 'none';
  mongoConfigured?: boolean;
  mongoConnected?: boolean;
  mongoError?: string | null;
  mode?: 'header' | 'pair' | null;
  authUser?: string;
  fingerprint?: string | null;
  updatedAt: string | null;
  lastRefreshedAt?: string | null;
  ephemeralStorage?: boolean;
  runtime?: 'vercel' | 'python' | 'node';
  envFallbackConfigured?: boolean;
  availableModels?: PublicModelInfo[];
}

export interface PythonExportFile {
  path: string;
  content: string;
}

export interface HeaderRow {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
}

export type PresetKey =
  | 'multipart'
  | 'fast-binary'
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'models-gateway'
  | 'models-openai'
  | 'health';

export interface PlaygroundLaunchSpec {
  preset: PresetKey;
  model?: string;
  thinkingMode?: ThinkingMode;
  nonce: number;
}
