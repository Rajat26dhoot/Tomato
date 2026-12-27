import { useState } from 'react';
import { ChevronRight, Compass, Layers, Radio } from 'lucide-react';
import type { OpsOrder, OpsSnapshot, SimulatorStatus } from '../../types/api';
import { cn, formatEta, shortId } from '../../lib/utils';
import { CityMap } from '../map/CityMap';
import { Badge } from '../ui/primitives';
import { KpiRibbon } from './KpiRibbon';
import { SimulatorDock } from './SimulatorDock';

interface OpsCommandViewProps {
  adminToken: string | null;
  snapshot: OpsSnapshot | null;
  simStatus: SimulatorStatus | null;
  onRefresh: () => void;
  onInspectOrder: (orderId: string) => void;
  onToast: (msg: string, tone?: 'success' | 'warn' | 'error') => void;
}

const STATUS_TONE: Record<string, 'amber' | 'emerald' | 'cyan' | 'tomato' | 'neutral'> = {
  PLACED: 'neutral',
  ACCEPTED: 'amber',
  READY: 'tomato',
  PICKED_UP: 'cyan',
  DELIVERED: 'emerald',
  CANCELLED: 'neutral',
};

export function OpsCommandView({
  adminToken,
  snapshot,
  simStatus,
  onRefresh,
  onInspectOrder,
  onToast,
}: OpsCommandViewProps) {
  const [showSurgeHeatmap, setShowSurgeHeatmap] = useState(true);
  const [feedOpen, setFeedOpen] = useState(true);

  const kpis = snapshot?.kpis ?? {
    active_orders: 0,
    delivered_orders: 0,
    total_orders: 0,
    online_riders: 0,
    total_riders: 0,
    pending_offers: 0,
    median_dispatch_latency_ms: 0,
    p95_dispatch_latency_ms: 0,
    batched_orders_pct: 0,
    surge_index: 1.0,
    race_conflicts_blocked: 0,
    offer_timeouts_cascaded: 0,
    invariant_violations: 0,
  };

  const activeOrders: OpsOrder[] = (snapshot?.orders ?? []).filter((o) =>
    ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status),
  );

  return (
    <div className="relative w-full h-full pt-14 overflow-hidden">
      {/* Full-bleed MapLibre Dark City Map */}
      <div className="absolute inset-0 top-14">
        <CityMap
          riders={snapshot?.riders ?? []}
          restaurants={snapshot?.restaurants ?? []}
          orders={snapshot?.orders ?? []}
          offers={snapshot?.active_offers ?? []}
          surgeZones={snapshot?.surge_zones ?? []}
          showSurgeHeatmap={showSurgeHeatmap}
          onSelectOrder={onInspectOrder}
        />
      </div>

      {/* Subtle top/bottom vignettes for floating HUD legibility */}
      <div className="pointer-events-none fixed inset-x-0 top-14 h-28 bg-gradient-to-b from-[#090D16]/75 to-transparent z-10" />
      <div className="pointer-events-none fixed inset-x-0 bottom-0 h-24 bg-gradient-to-t from-[#090D16]/75 to-transparent z-10" />

      {/* Floating KPI Ribbon */}
      <div className="relative z-20 px-4 pt-3 pointer-events-none">
        <div className="pointer-events-auto">
          <KpiRibbon kpis={kpis} throughput={snapshot?.throughput ?? []} />
        </div>
      </div>

      {/* Floating Map Legend */}
      <div className="fixed bottom-20 left-4 z-20 glass-panel-subtle rounded-xl px-3 py-2 hidden md:flex items-center gap-3 text-[10px] font-mono text-slate-300">
        <span className="flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-[3px] bg-amber-400/30 border border-amber-400" />
          Restaurant
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-[#FF3B5C] shadow-[0_0_8px_#FF3B5C]" />
          Dropoff
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-emerald-400" />
          Rider
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-cyan-400 ring-2 ring-cyan-400/40" />
          Batched
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 border-t-2 border-dashed border-amber-400" />
          Live Offer
        </span>
      </div>

      {/* Right Active Orders Drawer */}
      <div
        className={cn(
          'fixed top-[148px] right-4 bottom-24 z-20 w-[290px] transition-transform duration-300 hidden lg:flex flex-col',
          feedOpen ? 'translate-x-0' : 'translate-x-[310px]',
        )}
      >
        <div className="glass-panel rounded-2xl flex flex-col h-full overflow-hidden">
          <div className="px-3.5 py-2.5 border-b border-white/[0.08] flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Radio className="h-3.5 w-3.5 text-[#FF3B5C] animate-pulse" />
              <span className="text-xs font-semibold text-white">Live Orders</span>
              <Badge tone="tomato">{activeOrders.length}</Badge>
            </div>
            <button
              onClick={() => setFeedOpen(false)}
              className="text-slate-400 hover:text-white text-xs p-1 rounded hover:bg-white/[0.06]"
              title="Collapse"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
            {activeOrders.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center px-4 py-8 text-slate-400">
                <Compass className="h-8 w-8 mb-2 opacity-40" />
                <p className="text-xs font-medium text-slate-300">No active deliveries</p>
                <p className="text-[11px] mt-1">
                  Click <span className="text-[#FF3B5C] font-semibold">Run Sim</span> below to watch live dispatch & batching.
                </p>
              </div>
            ) : (
              activeOrders.slice(0, 40).map((order) => (
                <button
                  key={order.id}
                  onClick={() => onInspectOrder(order.id)}
                  className="w-full text-left p-2.5 rounded-xl bg-white/[0.03] hover:bg-white/[0.08] border border-white/[0.06] hover:border-white/15 transition-all group"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] font-semibold text-white">
                      #{shortId(order.id)}
                    </span>
                    <Badge tone={STATUS_TONE[order.status] ?? 'neutral'}>{order.status}</Badge>
                  </div>
                  <div className="text-[11px] text-slate-300 truncate mt-1">
                    {order.restaurant_name}
                  </div>
                  <div className="flex items-center justify-between mt-1.5 font-mono text-[10px] text-slate-400">
                    <span>ETA {formatEta(order.eta_seconds)}</span>
                    <div className="flex items-center gap-1.5">
                      {order.batch_id && (
                        <span className="inline-flex items-center gap-0.5 text-cyan-300">
                          <Layers className="h-2.5 w-2.5" /> BATCH
                        </span>
                      )}
                      {order.payment_status === 'PENDING' && (
                        <span className="text-amber-400">UNPAID</span>
                      )}
                      <ChevronRight className="h-3 w-3 opacity-0 group-hover:opacity-100 transition-opacity text-white" />
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </div>
      </div>

      {!feedOpen && (
        <button
          onClick={() => setFeedOpen(true)}
          className="fixed top-[148px] right-4 z-20 glass-panel rounded-xl px-3 py-2 text-xs font-medium text-white hidden lg:flex items-center gap-1.5 hover:bg-white/[0.1]"
        >
          <Radio className="h-3.5 w-3.5 text-[#FF3B5C]" />
          Live Orders ({activeOrders.length})
        </button>
      )}

      {/* Floating Bottom Simulator Control Dock */}
      <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-20 px-4 w-full max-w-fit">
        <SimulatorDock
          adminToken={adminToken}
          simStatus={simStatus}
          showSurgeHeatmap={showSurgeHeatmap}
          onToggleSurgeHeatmap={() => setShowSurgeHeatmap((v) => !v)}
          onActionComplete={onRefresh}
          onToast={onToast}
        />
      </div>
    </div>
  );
}
