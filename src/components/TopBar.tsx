interface TopBarProps {
  activeView: 'test' | 'admin' | 'deploy';
  onSelectView: (view: 'test' | 'admin' | 'deploy') => void;
  authRequired: boolean;
  authenticated: boolean;
  onLogout: () => void;
  primaryActionLabel: string;
  onPrimaryAction: () => void;
  primaryActionDisabled: boolean;
}

export function TopBar({
  activeView,
  onSelectView,
  authRequired,
  authenticated,
  onLogout,
  primaryActionLabel,
  onPrimaryAction,
  primaryActionDisabled,
}: TopBarProps) {
  return (
    <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-8 px-6 py-3.5">
        <button
          type="button"
          onClick={() => onSelectView('test')}
          className="whitespace-nowrap shrink-0 text-left text-lg font-bold tracking-tight text-slate-900 dark:text-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 rounded"
        >
          Gemini Gateway
        </button>

        <nav className="flex items-center gap-6 text-sm font-medium text-slate-600 dark:text-slate-300">
          <button
            type="button"
            onClick={() => onSelectView('test')}
            className={`whitespace-nowrap shrink-0 cursor-pointer transition-colors hover:text-slate-900 dark:hover:text-white ${
              activeView === 'test'
                ? 'text-slate-950 underline decoration-emerald-600 decoration-2 underline-offset-8 dark:text-white'
                : ''
            }`}
          >
            Test Extraction
          </button>
          <button
            type="button"
            onClick={() => onSelectView('admin')}
            className={`whitespace-nowrap shrink-0 cursor-pointer transition-colors hover:text-slate-900 dark:hover:text-white ${
              activeView === 'admin'
                ? 'text-slate-950 underline decoration-emerald-600 decoration-2 underline-offset-8 dark:text-white'
                : ''
            }`}
          >
            Cookie Admin
          </button>
          <button
            type="button"
            onClick={() => onSelectView('deploy')}
            className={`whitespace-nowrap shrink-0 cursor-pointer transition-colors hover:text-slate-900 dark:hover:text-white ${
              activeView === 'deploy'
                ? 'text-slate-950 underline decoration-emerald-600 decoration-2 underline-offset-8 dark:text-white'
                : ''
            }`}
          >
            Deploy Files
          </button>
          {authRequired && authenticated && (
            <button
              type="button"
              onClick={onLogout}
              className="whitespace-nowrap shrink-0 cursor-pointer transition-colors hover:text-red-600 dark:hover:text-red-400"
            >
              Sign Out
            </button>
          )}
        </nav>

        <div className="flex items-center shrink-0">
          <button
            type="button"
            onClick={onPrimaryAction}
            disabled={primaryActionDisabled}
            className="whitespace-nowrap shrink-0 rounded-lg border border-slate-200 bg-slate-100 px-4 py-2 text-xs font-semibold text-slate-900 transition-colors hover:bg-slate-200 disabled:cursor-not-allowed disabled:opacity-45 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:hover:bg-slate-700"
          >
            {primaryActionLabel}
          </button>
        </div>
      </div>
    </header>
  );
}
