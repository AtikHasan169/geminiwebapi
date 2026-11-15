export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
}

export interface CookieStatus {
  configured: boolean;
  source: 'admin_store' | 'env' | 'none';
  updatedAt: string | null;
}

export interface PythonExportFile {
  path: string;
  content: string;
}
