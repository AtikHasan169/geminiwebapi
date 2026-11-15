export type StudioView = 'playground' | 'models' | 'docs' | 'admin' | 'deploy';

export type ApiProtocol = 'multipart' | 'openai' | 'claude' | 'gemini';

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface PublicModelInfo {
  id: string;
  displayName: string;
  category: 'auto' | 'pro' | 'flash' | 'thinking' | 'other';
  supportsThinking: boolean;
  supportsVision?: boolean;
  protocols?: ApiProtocol[];
  isAvailable?: boolean;
  isAlias?: boolean;
  description?: string;
}

export interface ModelsResponse {
  models: PublicModelInfo[];
  liveDiscovered: boolean;
  accountSlot?: string;
  defaultModel?: string;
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
  | 'openai'
  | 'claude'
  | 'gemini'
  | 'models-gateway'
  | 'models-openai'
  | 'health';

export interface PlaygroundLaunchSpec {
  preset: PresetKey;
  model?: string;
  nonce: number;
}
