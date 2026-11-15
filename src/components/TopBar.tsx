import type { StudioView } from '../types.ts';

interface TopBarProps {
  activeView: StudioView;
  onSelectView: (view: StudioView) => void;
  primaryActionLabel: string;
  onPrimaryAction: () => void;
  primaryActionDisabled: boolean;
}

const NAV_ITEMS: Array<{ id: StudioView; label: string }> = [
  { id: 'playground', label: 'Playground' },
  { id: 'models', label: 'Models' },
  { id: 'docs', label: 'API Docs' },
  { id: 'admin', label: 'Cookie Admin' },
  { id: 'deploy', label: 'Deploy' },
];

export function TopBar({
  activeView,
  onSelectView,
  primaryActionLabel,
  onPrimaryAction,
  primaryActionDisabled,
}: TopBarProps) {
  return (
    <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-[#0D1320]">
      <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-4 px-4 py-3 md:gap-8 md:px-6 md:py-3.5">
        <button
          type="button"
          onClick={() => onSelectView('playground')}
          className="shrink-0 whitespace-nowrap rounded text-left text-base font-bold tracking-tight text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 dark:text-slate-100"
        >
          Gemini Gateway
        </button>

        <nav
          aria-label="Primary navigation"
          className="hidden items-center gap-6 overflow-x-auto text-sm font-medium text-slate-600 md:flex dark:text-slate-400"
        >
          {NAV_ITEMS.map((item) => {
            const active = activeView === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectView(item.id)}
                className={`shrink-0 whitespace-nowrap cursor-pointer transition-colors hover:text-slate-900 dark:hover:text-slate-100 ${
                  active
                    ? 'font-semibold text-slate-950 underline decoration-emerald-500 decoration-2 underline-offset-8 dark:text-white'
                    : ''
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

        <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={onPrimaryAction}
            disabled={primaryActionDisabled}
            className="min-h-[40px] shrink-0 whitespace-nowrap rounded-lg bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-45 md:px-4 dark:bg-emerald-600 dark:hover:bg-emerald-500"
          >
            {primaryActionLabel}
          </button>
        </div>
      </div>
    </header>
  );
}
