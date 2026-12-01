import { useState } from 'react';
import type { FormEvent } from 'react';
import { Eye, EyeOff, Lock } from 'lucide-react';

interface LoginGateProps {
  onSuccess: (adminToken?: string) => void;
}

export function LoginGate({ onSuccess }: LoginGateProps) {
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!password.trim() || submitting) return;
    setError('');
    setSubmitting(true);

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      const rawText = await res.text();
      let body: { ok?: boolean; adminToken?: string; detail?: string } = {};
      try {
        body = JSON.parse(rawText) as { ok?: boolean; adminToken?: string; detail?: string };
      } catch {
        // Non-JSON server response
      }
      if (!res.ok) {
        const fallback =
          res.status >= 500
            ? `Server error (${res.status}) while verifying login.`
            : 'Invalid APP_PASSWORD.';
        setError(body.detail || fallback);
        return;
      }
      setPassword('');
      onSuccess(body.adminToken);
    } catch {
      setError('Network error while verifying password.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto my-6 w-full max-w-sm rounded-xl border border-slate-200 bg-white p-5 sm:my-10 sm:p-6 dark:border-slate-800 dark:bg-[#111827]">
      <div className="mb-4 flex items-center gap-2.5">
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
          <Lock className="h-4 w-4" />
        </div>
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            Cookie Admin Sign In
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Enter APP_PASSWORD to unlock admin settings
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label
            htmlFor="admin-password"
            className="mb-1.5 block text-xs font-medium text-slate-700 dark:text-slate-300"
          >
            APP_PASSWORD
          </label>
          <div className="relative">
            <input
              id="admin-password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter secure password"
              required
              className="min-h-[44px] w-full rounded-lg border border-slate-200 bg-slate-50 py-2 pr-11 pl-3 text-sm text-slate-900 outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20 dark:border-slate-700 dark:bg-[#090D16] dark:text-slate-100"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="absolute top-1/2 right-1 flex min-h-[40px] min-w-[40px] -translate-y-1/2 items-center justify-center rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/70 dark:bg-red-950/60 dark:text-red-300"
          >
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={submitting}
          className="min-h-[44px] w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-500"
        >
          {submitting ? 'Signing In...' : 'Unlock Cookie Admin'}
        </button>
      </form>
    </div>
  );
}
