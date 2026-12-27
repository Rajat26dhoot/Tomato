import {
  Activity,
  ExternalLink,
  Flame,
  Navigation,
  Radar,
  ShieldCheck,
  SlidersHorizontal,
} from 'lucide-react';
import { API_BASE } from '../../lib/api';
import { cn } from '../../lib/utils';

export type WorkspaceView = 'ops' | 'tracking' | 'sandbox' | 'audit';

interface TopNavProps {
  activeView: WorkspaceView;
  onChangeView: (view: WorkspaceView) => void;
  sseConnected: boolean;
  surgeIndex: number;
  onlineRiders: number;
  activeOrders: number;
}

const NAV_ITEMS: Array<{
  id: WorkspaceView;
  label: string;
  shortLabel: string;
  icon: typeof Radar;
}> = [
  { id: 'ops', label: 'Ops Command', shortLabel: 'Ops', icon: Radar },
  { id: 'tracking', label: 'Customer Track', shortLabel: 'Track', icon: Navigation },
  { id: 'sandbox', label: 'E2E Sandbox', shortLabel: 'Sandbox', icon: SlidersHorizontal },
  { id: 'audit', label: 'Audit Inspector', shortLabel: 'Audit', icon: ShieldCheck },
];

export function TopNav({
  activeView,
  onChangeView,
  sseConnected,
  surgeIndex,
  onlineRiders,
  activeOrders,
}: TopNavProps) {
  return (
    <header className="fixed top-0 left-0 right-0 z-40 h-14 px-4 flex items-center justify-between bg-[#090D16]/85 backdrop-blur-xl border-b border-white/[0.08]">
      {/* Brand */}
      <div className="flex items-center gap-3">
        <div className="relative h-8 w-8 rounded-xl bg-gradient-to-br from-[#FF3B5C] to-[#e11d48] flex items-center justify-center shadow-[0_0_20px_rgba(255,59,92,0.45)]">
          <svg viewBox="0 0 24 24" className="h-4.5 w-4.5 text-white fill-current">
            <path d="M12 6c-4.4 0-8 3.1-8 7.2 0 4.3 3.4 7.8 8 7.8s8-3.5 8-7.8C20 9.1 16.4 6 12 6zm0-3c.6 0 1 .4 1 1v1.2c1.2.1 2.2-.3 2.9-.8-.2 1.2-1.1 2.1-2.5 2.4-.5.1-1 .1-1.4 0-.4.1-.9.1-1.4 0-1.4-.3-2.3-1.2-2.5-2.4.7.5 1.7.9 2.9.8V4c0-.6.4-1 1-1z" />
          </svg>
          <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-400 border-2 border-[#090D16]" />
        </div>
        <div className="leading-tight">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold tracking-tight text-white">TOMATO</span>
            <span className="text-[10px] font-mono uppercase tracking-widest px-1.5 py-0.5 rounded bg-white/[0.07] text-slate-300 border border-white/10">
              DISPATCH OS
            </span>
          </div>
          <p className="text-[10px] text-slate-400 font-mono hidden sm:block">
            50k orders/day • Single-City Engine
          </p>
        </div>
      </div>

      {/* Mode Switcher */}
      <nav className="flex items-center gap-1 p-1 rounded-xl bg-white/[0.04] border border-white/[0.08]">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeView === item.id;
          return (
            <button
              key={item.id}
              onClick={() => onChangeView(item.id)}
              className={cn(
                'relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-all duration-150',
                active
                  ? 'bg-[#FF3B5C] text-white shadow-[0_0_16px_rgba(255,59,92,0.4)]'
                  : 'text-slate-400 hover:text-slate-100 hover:bg-white/[0.06]',
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              <span className="hidden md:inline">{item.label}</span>
              <span className="md:hidden">{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>

      {/* Right Status Pills */}
      <div className="flex items-center gap-2">
        <div className="hidden xl:flex items-center gap-3 px-3 py-1 rounded-lg bg-white/[0.04] border border-white/[0.08] font-mono text-[11px]">
          <span className="text-slate-400">
            ORD <span className="text-white font-semibold">{activeOrders}</span>
          </span>
          <span className="h-3 w-px bg-white/10" />
          <span className="text-slate-400">
            RDR <span className="text-emerald-400 font-semibold">{onlineRiders}</span>
          </span>
          <span className="h-3 w-px bg-white/10" />
          <span className="flex items-center gap-1 text-amber-400 font-semibold">
            <Flame className="h-3 w-3" />
            {surgeIndex.toFixed(2)}x
          </span>
        </div>

        <div
          className={cn(
            'flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-mono font-semibold border',
            sseConnected
              ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
              : 'bg-amber-500/10 text-amber-300 border-amber-500/30',
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              sseConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400',
            )}
          />
          <Activity className="h-3 w-3 hidden sm:block" />
          <span>{sseConnected ? 'SSE LIVE' : 'SYNCING'}</span>
        </div>

        <a
          href={`${API_BASE || 'http://localhost:3000'}/docs`}
          target="_blank"
          rel="noreferrer"
          className="hidden sm:inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-mono text-slate-300 hover:text-white bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 transition-colors"
        >
          <span>/docs</span>
          <ExternalLink className="h-3 w-3" />
        </a>
      </div>
    </header>
  );
}
