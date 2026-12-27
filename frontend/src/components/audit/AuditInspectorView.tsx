import { useState } from 'react';
import {
  CheckCircle2,
  ExternalLink,
  FileJson,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { API_BASE } from '../../lib/api';
import type { AuditLogEntry, OpsKpis } from '../../types/api';
import { cn, formatRelativeTime, shortId } from '../../lib/utils';
import { Badge } from '../ui/primitives';

const CATEGORIES = [
  'ALL',
  'DISPATCH',
  'RACE_GUARD',
  'PAYMENT',
  'ORDER',
  'SWEEPER',
  'SUPPORT',
  'SURGE',
  'SIMULATOR',
];

const SEVERITY_TONE: Record<string, 'emerald' | 'amber' | 'rose' | 'cyan'> = {
  success: 'emerald',
  warn: 'amber',
  error: 'rose',
  info: 'cyan',
};

export function AuditInspectorView({
  logs,
  kpis,
}: {
  logs: AuditLogEntry[];
  kpis: OpsKpis | undefined;
}) {
  const [filter, setFilter] = useState('ALL');

  const filtered = filter === 'ALL' ? logs : logs.filter((l) => l.category === filter);

  return (
    <div className="h-full pt-14 px-4 pb-4 flex flex-col gap-3 overflow-hidden">
      {/* System Health Strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="glass-panel rounded-2xl p-3.5 flex items-center justify-between">
          <div>
            <div className="text-[10px] font-mono uppercase text-slate-400">DB Invariants</div>
            <div className="text-lg font-bold font-mono text-emerald-400 mt-0.5">
              {kpis?.invariant_violations ?? 0} Violations
            </div>
          </div>
          <CheckCircle2 className="h-6 w-6 text-emerald-400/70" />
        </div>

        <div className="glass-panel rounded-2xl p-3.5 flex items-center justify-between">
          <div>
            <div className="text-[10px] font-mono uppercase text-slate-400">Race Conflicts Blocked</div>
            <div className="text-lg font-bold font-mono text-violet-300 mt-0.5">
              {kpis?.race_conflicts_blocked ?? 0}
            </div>
          </div>
          <ShieldAlert className="h-6 w-6 text-violet-400/70" />
        </div>

        <div className="glass-panel rounded-2xl p-3.5 flex items-center justify-between">
          <div>
            <div className="text-[10px] font-mono uppercase text-slate-400">Timeout Cascades</div>
            <div className="text-lg font-bold font-mono text-amber-300 mt-0.5">
              {kpis?.offer_timeouts_cascaded ?? 0}
            </div>
          </div>
          <ShieldCheck className="h-6 w-6 text-amber-400/70" />
        </div>

        <div className="glass-panel rounded-2xl p-3.5 flex items-center justify-center gap-2">
          <a
            href={`${API_BASE || 'http://localhost:3000'}/docs`}
            target="_blank"
            rel="noreferrer"
            className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#FF3B5C]/15 hover:bg-[#FF3B5C]/25 border border-[#FF3B5C]/35 text-xs font-semibold text-[#FF7A91] transition-colors"
          >
            OpenAPI /docs <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <a
            href={`${API_BASE || 'http://localhost:3000'}/docs/json`}
            target="_blank"
            rel="noreferrer"
            className="flex items-center justify-center gap-1 px-2.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/10 text-xs font-mono text-slate-300"
            title="OpenAPI 3.1 JSON Spec"
          >
            <FileJson className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>

      {/* Scrolling Event Stream */}
      <div className="glass-panel rounded-2xl flex-1 flex flex-col min-h-0 overflow-hidden">
        <div className="px-4 py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-emerald-400" />
            <span className="text-xs font-bold text-white uppercase tracking-wider">
              Live Dispatch & Security Audit Stream
            </span>
            <Badge tone="neutral">{filtered.length} events</Badge>
          </div>

          <div className="flex flex-wrap gap-1">
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                onClick={() => setFilter(cat)}
                className={cn(
                  'px-2 py-1 rounded-md text-[10px] font-mono font-semibold border transition-colors',
                  filter === cat
                    ? 'bg-[#FF3B5C] border-[#FF3B5C] text-white'
                    : 'bg-white/[0.04] border-white/10 text-slate-400 hover:text-white',
                )}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto divide-y divide-white/[0.05] font-mono text-[11px]">
          {filtered.length === 0 ? (
            <div className="p-12 text-center text-slate-500">
              No audit events recorded for filter <span className="text-slate-300">{filter}</span> yet.
            </div>
          ) : (
            filtered.map((entry, idx) => (
              <div
                key={entry.id ?? `${entry.created_at}-${idx}`}
                className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center gap-2 hover:bg-white/[0.03] transition-colors"
              >
                <span className="text-slate-500 text-[10px] w-20 shrink-0">
                  {formatRelativeTime(entry.created_at)}
                </span>
                <div className="flex items-center gap-1.5 w-40 shrink-0">
                  <Badge tone={SEVERITY_TONE[entry.severity] ?? 'cyan'}>{entry.category}</Badge>
                </div>
                <span className="text-slate-200 flex-1 leading-snug">{entry.message}</span>
                <div className="flex items-center gap-2 text-[10px] text-slate-500 shrink-0">
                  {entry.order_id && <span>ord:{shortId(entry.order_id)}</span>}
                  {entry.rider_id && <span>rdr:{shortId(entry.rider_id)}</span>}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
