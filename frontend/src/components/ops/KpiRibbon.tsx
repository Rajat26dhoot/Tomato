import { Area, AreaChart, ResponsiveContainer } from 'recharts';
import {
  Bike,
  Clock,
  Flame,
  Layers,
  Package,
  ShieldAlert,
} from 'lucide-react';
import type { OpsKpis } from '../../types/api';
import { cn } from '../../lib/utils';

interface KpiRibbonProps {
  kpis: OpsKpis;
  throughput: Array<{ time: string; orders: number }>;
}

export function KpiRibbon({ kpis, throughput }: KpiRibbonProps) {
  const cards = [
    {
      label: 'Active Orders',
      value: kpis.active_orders,
      sub: `${kpis.delivered_orders} delivered`,
      icon: Package,
      accent: 'text-[#FF3B5C]',
      bg: 'bg-[#FF3B5C]/10 border-[#FF3B5C]/25',
    },
    {
      label: 'Online Riders',
      value: kpis.online_riders,
      sub: `${kpis.pending_offers} live offers`,
      icon: Bike,
      accent: 'text-emerald-400',
      bg: 'bg-emerald-500/10 border-emerald-500/25',
    },
    {
      label: 'Median Dispatch',
      value: `${kpis.median_dispatch_latency_ms}ms`,
      sub: `p95 ${kpis.p95_dispatch_latency_ms}ms`,
      icon: Clock,
      accent: 'text-cyan-400',
      bg: 'bg-cyan-500/10 border-cyan-500/25',
    },
    {
      label: 'Batched Rate',
      value: `${kpis.batched_orders_pct.toFixed(1)}%`,
      sub: '2-order routes',
      icon: Layers,
      accent: 'text-sky-400',
      bg: 'bg-sky-500/10 border-sky-500/25',
    },
    {
      label: 'Surge Index',
      value: `${kpis.surge_index.toFixed(2)}x`,
      sub: kpis.surge_index > 1.2 ? 'Peak active' : 'Normal load',
      icon: Flame,
      accent: kpis.surge_index > 1.2 ? 'text-amber-400' : 'text-slate-300',
      bg:
        kpis.surge_index > 1.2
          ? 'bg-amber-500/15 border-amber-500/35'
          : 'bg-white/[0.06] border-white/10',
    },
    {
      label: 'Race Blocks',
      value: kpis.race_conflicts_blocked,
      sub: `${kpis.invariant_violations} violations`,
      icon: ShieldAlert,
      accent: 'text-violet-400',
      bg: 'bg-violet-500/10 border-violet-500/25',
    },
  ];

  return (
    <div className="flex flex-wrap lg:flex-nowrap items-stretch gap-2.5">
      {cards.map((c) => {
        const Icon = c.icon;
        return (
          <div
            key={c.label}
            className="glass-panel rounded-xl px-3.5 py-2.5 flex items-center gap-3 min-w-[140px] flex-1"
          >
            <div className={cn('h-8 w-8 rounded-lg border flex items-center justify-center shrink-0', c.bg)}>
              <Icon className={cn('h-4 w-4', c.accent)} />
            </div>
            <div className="min-w-0">
              <div className="text-[10px] uppercase tracking-wider text-slate-400 font-medium truncate">
                {c.label}
              </div>
              <div className="text-base font-bold font-mono text-white leading-tight mt-0.5">
                {c.value}
              </div>
              <div className="text-[10px] font-mono text-slate-400 truncate">{c.sub}</div>
            </div>
          </div>
        );
      })}

      {/* Live Throughput Sparkline */}
      <div className="glass-panel rounded-xl px-3.5 py-2 hidden xl:flex items-center gap-3 w-[210px] shrink-0">
        <div className="flex-1 min-w-0">
          <div className="text-[10px] uppercase tracking-wider text-slate-400 font-medium">
            Throughput /m
          </div>
          <div className="h-9 w-full mt-1">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={throughput}>
                <defs>
                  <linearGradient id="tomatoSpark" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#FF3B5C" stopOpacity={0.55} />
                    <stop offset="95%" stopColor="#FF3B5C" stopOpacity={0} />
                  </linearGradient>
                </defs>
                <Area
                  type="monotone"
                  dataKey="orders"
                  stroke="#FF3B5C"
                  strokeWidth={2}
                  fill="url(#tomatoSpark)"
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
    </div>
  );
}
