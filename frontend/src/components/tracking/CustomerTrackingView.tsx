import { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Bike,
  CheckCircle2,
  Clock,
  CreditCard,
  Layers,
  MapPin,
  Package,
  Radio,
  UtensilsCrossed,
} from 'lucide-react';
import type { OpsOrder, OpsSnapshot } from '../../types/api';
import { useOrderTrack } from '../../hooks/useOrderTrack';
import { cn, formatEta, shortId } from '../../lib/utils';
import { CityMap } from '../map/CityMap';
import { Badge } from '../ui/primitives';
import { SupportDrawer } from './SupportDrawer';

interface CustomerTrackingViewProps {
  adminToken: string | null;
  snapshot: OpsSnapshot | null;
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
}

const STEPS = [
  { key: 'PLACED', label: 'Placed', icon: Package },
  { key: 'PAID', label: 'Paid', icon: CreditCard },
  { key: 'ACCEPTED', label: 'Accepted', icon: UtensilsCrossed },
  { key: 'READY', label: 'Ready', icon: CheckCircle2 },
  { key: 'PICKED_UP', label: 'On the way', icon: Bike },
  { key: 'DELIVERED', label: 'Delivered', icon: MapPin },
];

function computeStepIndex(status: string | undefined, paymentStatus: string | undefined): number {
  if (!status) return -1;
  if (status === 'DELIVERED') return 5;
  if (status === 'PICKED_UP') return 4;
  if (status === 'READY') return 3;
  if (status === 'ACCEPTED') return 2;
  if (status === 'PLACED' && paymentStatus === 'PAID') return 1;
  return 0;
}

export function CustomerTrackingView({
  adminToken,
  snapshot,
  selectedOrderId,
  onSelectOrder,
}: CustomerTrackingViewProps) {
  const orders = snapshot?.orders ?? [];

  // Auto-select most recent active order if none selected
  useEffect(() => {
    if (!selectedOrderId && orders.length > 0) {
      const preferred =
        orders.find((o) => ['PICKED_UP', 'READY', 'ACCEPTED'].includes(o.status)) ?? orders[0];
      onSelectOrder(preferred.id);
    }
  }, [selectedOrderId, orders, onSelectOrder]);

  const selectedOrder: OpsOrder | null = useMemo(
    () => orders.find((o) => o.id === selectedOrderId) ?? null,
    [orders, selectedOrderId],
  );

  const { tracking, events, connected } = useOrderTrack(selectedOrderId, adminToken);
  const [countdown, setCountdown] = useState<number | null>(null);

  const liveStatus = tracking?.status ?? selectedOrder?.status;
  const livePayment = tracking?.payment_status ?? selectedOrder?.payment_status;
  const liveEta = tracking?.eta_seconds ?? selectedOrder?.eta_seconds ?? null;
  const liveRiderLoc = tracking?.rider_location ?? null;

  useEffect(() => {
    setCountdown(liveEta);
  }, [liveEta]);

  useEffect(() => {
    if (countdown === null || countdown <= 0 || liveStatus === 'DELIVERED') return;
    const t = window.setInterval(() => {
      setCountdown((prev) => (prev && prev > 0 ? prev - 1 : prev));
    }, 1000);
    return () => clearInterval(t);
  }, [countdown !== null, liveStatus]);

  const stepIdx = computeStepIndex(liveStatus, livePayment);
  const assignedRider = selectedOrder?.assigned_rider_id
    ? snapshot?.riders.find((r) => r.id === selectedOrder.assigned_rider_id)
    : undefined;

  const focusCoords =
    liveRiderLoc ??
    (assignedRider?.lat != null && assignedRider?.lng != null
      ? { lat: assignedRider.lat, lng: assignedRider.lng }
      : selectedOrder?.pickup_location ?? null);

  return (
    <div className="h-full pt-14 px-4 pb-4 grid grid-cols-1 lg:grid-cols-12 gap-4 overflow-hidden">
      {/* Left: Order Selector & Live Map */}
      <div className="lg:col-span-8 flex flex-col gap-3 min-h-0">
        {/* Order Picker & Status Card */}
        <div className="glass-panel rounded-2xl p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <select
                value={selectedOrderId ?? ''}
                onChange={(e) => onSelectOrder(e.target.value)}
                className="bg-white/[0.06] border border-white/15 rounded-xl px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-[#FF3B5C] max-w-[300px]"
              >
                {orders.length === 0 && <option value="">No orders yet — seed or run sim</option>}
                {orders.map((o) => (
                  <option key={o.id} value={o.id} className="bg-[#0f172a] text-white">
                    #{shortId(o.id)} • {o.status} • {o.restaurant_name}
                  </option>
                ))}
              </select>

              <div className="hidden sm:flex items-center gap-2">
                <Badge tone={connected ? 'emerald' : 'amber'}>
                  <Radio className="h-2.5 w-2.5" />
                  {connected ? 'SSE STREAM' : 'CONNECTING'}
                </Badge>
                {selectedOrder?.batch_id && (
                  <Badge tone="cyan">
                    <Layers className="h-2.5 w-2.5" />
                    BATCHED
                  </Badge>
                )}
              </div>
            </div>

            {/* Dynamic Countdown ETA Pill */}
            <div className="flex items-center gap-2.5 px-4 py-2 rounded-xl bg-gradient-to-r from-[#FF3B5C]/20 to-amber-500/10 border border-[#FF3B5C]/35">
              <Clock className="h-4 w-4 text-[#FF3B5C]" />
              <div className="leading-none">
                <div className="text-[9px] uppercase tracking-widest text-slate-300 font-mono">
                  Live ETA
                </div>
                <div className="text-lg font-bold font-mono text-white mt-0.5">
                  {formatEta(countdown)}
                </div>
              </div>
            </div>
          </div>

          {/* Animated Progress Stepper */}
          <div className="relative pt-2 pb-1">
            <div className="absolute top-[22px] left-6 right-6 h-0.5 bg-white/[0.08]" />
            <motion.div
              className="absolute top-[22px] left-6 h-0.5 bg-gradient-to-r from-[#FF3B5C] via-amber-400 to-emerald-400"
              initial={{ width: 0 }}
              animate={{
                width:
                  stepIdx <= 0 ? '0%' : `${Math.min(100, (stepIdx / (STEPS.length - 1)) * 100)}%`,
              }}
              transition={{ duration: 0.45 }}
            />
            <div className="relative grid grid-cols-6 gap-1">
              {STEPS.map((step, idx) => {
                const Icon = step.icon;
                const done = idx <= stepIdx;
                const active = idx === stepIdx;
                return (
                  <div key={step.key} className="flex flex-col items-center gap-1.5 text-center">
                    <div
                      className={cn(
                        'h-7 w-7 rounded-full border flex items-center justify-center transition-all',
                        active
                          ? 'bg-[#FF3B5C] border-white/60 text-white shadow-[0_0_18px_rgba(255,59,92,0.6)] scale-110'
                          : done
                            ? 'bg-emerald-500/20 border-emerald-400/60 text-emerald-300'
                            : 'bg-[#0b1120] border-white/15 text-slate-500',
                      )}
                    >
                      <Icon className="h-3.5 w-3.5" />
                    </div>
                    <span
                      className={cn(
                        'text-[10px] font-medium',
                        active ? 'text-white' : done ? 'text-emerald-300' : 'text-slate-500',
                      )}
                    >
                      {step.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Locked-on Map */}
        <div className="relative flex-1 min-h-[280px] rounded-2xl overflow-hidden border border-white/10">
          <CityMap
            riders={
              assignedRider
                ? [
                    {
                      ...assignedRider,
                      lat: liveRiderLoc?.lat ?? assignedRider.lat,
                      lng: liveRiderLoc?.lng ?? assignedRider.lng,
                    },
                  ]
                : []
            }
            restaurants={
              selectedOrder
                ? snapshot?.restaurants.filter((r) => r.id === selectedOrder.restaurant_id) ?? []
                : []
            }
            orders={selectedOrder ? [selectedOrder] : []}
            offers={
              selectedOrder
                ? (snapshot?.active_offers ?? []).filter((of) => of.order_id === selectedOrder.id)
                : []
            }
            showSurgeHeatmap={false}
            selectedOrderId={selectedOrderId}
            focusCoords={focusCoords}
            zoom={13.6}
          />

          {/* Telemetry Overlay */}
          {selectedOrder && (
            <div className="absolute bottom-3 left-3 glass-panel-subtle rounded-xl px-3 py-2 text-[11px] font-mono space-y-0.5">
              <div className="text-slate-400">
                SSE Events: <span className="text-emerald-300 font-semibold">{events.length}</span>
              </div>
              <div className="text-slate-400">
                Rider:{' '}
                <span className="text-white">
                  {assignedRider ? `${assignedRider.name} (${assignedRider.active_load}/${assignedRider.capacity})` : 'Assigning...'}
                </span>
              </div>
              <div className="text-slate-400">
                Coords:{' '}
                <span className="text-cyan-300">
                  {focusCoords ? `${focusCoords.lat.toFixed(4)}, ${focusCoords.lng.toFixed(4)}` : '—'}
                </span>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right: AI Support Chat Drawer */}
      <div className="lg:col-span-4 min-h-[340px] lg:min-h-0 flex flex-col">
        <SupportDrawer adminToken={adminToken} orderId={selectedOrderId} />
      </div>
    </div>
  );
}
