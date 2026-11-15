export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface PublicModelInfo {
  id: string;
  displayName: string;
  category: 'auto' | 'pro' | 'flash' | 'thinking' | 'other';
  supportsThinking: boolean;
}

export interface CookieStatus {
  configured: boolean;
  source: 'admin_store' | 'env' | 'none';
  mode?: 'header' | 'pair' | null;
  authUser?: string;
  fingerprint?: string | null;
  updatedAt: string | null;
  availableModels?: PublicModelInfo[];
}

export interface PythonExportFile {
  path: string;
  content: string;
}
