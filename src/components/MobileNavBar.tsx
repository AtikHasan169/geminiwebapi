import { BookOpen, Cpu, KeyRound, Package, TerminalSquare } from 'lucide-react';
import type { StudioView } from '../types.ts';

interface MobileNavBarProps {
  activeView: StudioView;
  onSelectView: (view: StudioView) => void;
}

const MOBILE_TABS: Array<{
  id: StudioView;
  label: string;
  Icon: typeof TerminalSquare;
}> = [
  { id: 'playground', label: 'Test', Icon: TerminalSquare },
  { id: 'models', label: 'Models', Icon: Cpu },
  { id: 'docs', label: 'Docs', Icon: BookOpen },
  { id: 'admin', label: 'Admin', Icon: KeyRound },
  { id: 'deploy', label: 'Deploy', Icon: Package },
];

export function MobileNavBar({ activeView, onSelectView }: MobileNavBarProps) {
  return (
    <nav
      aria-label="Mobile navigation"
      style={{ paddingBottom: 'env(safe-area-inset-bottom)' }}
      className="fixed right-0 bottom-0 left-0 z-40 border-t border-slate-200 bg-white/95 backdrop-blur-md md:hidden dark:border-slate-800 dark:bg-[#0D1320]/95"
    >
      <div className="grid h-16 grid-cols-5">
        {MOBILE_TABS.map(({ id, label, Icon }) => {
          const active = activeView === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => onSelectView(id)}
              aria-current={active ? 'page' : undefined}
              className={`flex min-h-[44px] flex-col items-center justify-center gap-1 px-1 transition-colors ${
                active
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" />
              <span className={`text-[11px] leading-none ${active ? 'font-semibold' : 'font-medium'}`}>
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
