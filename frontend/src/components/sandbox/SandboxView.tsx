import { useCallback, useEffect, useState } from 'react';
import {
  Bike,
  CheckCircle2,
  CreditCard,
  KeyRound,
  MapPin,
  RefreshCw,
  ShoppingBag,
  UtensilsCrossed,
  XCircle,
} from 'lucide-react';
import { api, ApiError } from '../../lib/api';
import type { DetailedOffer, OpsSnapshot } from '../../types/api';
import { shortId } from '../../lib/utils';
import { CityMap } from '../map/CityMap';
import { Badge, Button } from '../ui/primitives';

interface SandboxActors {
  customer: { id: string; token: string };
  restaurant: { id: string; token: string; name: string };
  riders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }>;
}

interface SandboxViewProps {
  adminToken: string | null;
  snapshot: OpsSnapshot | null;
  onRefresh: () => void;
  onToast: (msg: string, tone?: 'success' | 'warn' | 'error') => void;
}

function CountdownRing({ expiresAt }: { expiresAt: string }) {
  const [remaining, setRemaining] = useState(30);

  useEffect(() => {
    const update = () => {
      const diff = Math.max(0, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000));
      setRemaining(diff);
    };
    update();
    const t = window.setInterval(update, 250);
    return () => clearInterval(t);
  }, [expiresAt]);

  const radius = 16;
  const circumference = 2 * Math.PI * radius;
  const pct = Math.min(1, remaining / 30);
  const offset = circumference * (1 - pct);

  return (
    <div className="relative h-10 w-10 flex items-center justify-center shrink-0">
      <svg className="h-10 w-10 -rotate-90" viewBox="0 0 40 40">
        <circle cx="20" cy="20" r={radius} fill="none" stroke="rgba(255,255,255,0.1)" strokeWidth="3" />
        <circle
          cx="20"
          cy="20"
          r={radius}
          fill="none"
          stroke={remaining <= 10 ? '#FF3B5C' : '#F59E0B'}
          strokeWidth="3"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
        />
      </svg>
      <span className="absolute font-mono text-[10px] font-bold text-white">{remaining}s</span>
    </div>
  );
}

export function SandboxView({ adminToken, snapshot, onRefresh, onToast }: SandboxViewProps) {
  const [actors, setActors] = useState<SandboxActors | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => `idem-${Date.now().toString(36)}`);
  const [total, setTotal] = useState('28.50');
  const [order, setOrder] = useState<{ id: string; status: string; payment_status: string; total: number } | null>(null);
  const [lastWebhook, setLastWebhook] = useState<{
    event_id: string;
    x_signature: string;
    duplicate: boolean;
  } | null>(null);
  const [offers, setOffers] = useState<DetailedOffer[]>([]);
  const [selectedRiderIdx, setSelectedRiderIdx] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [lastActionLog, setLastActionLog] = useState<string>('Ready. Click "Provision Sandbox Actors" to begin.');

  const activeRider = actors?.riders[selectedRiderIdx] ?? null;

  const provision = async () => {
    setBusy('provision');
    try {
      const center = { lat: 12.9716, lng: 77.5946 };
      const res = await api.seedActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: center,
        rider_capacity: 2,
        spread_km: 0.6,
      });
      setActors({
        customer: res.customers[0],
        restaurant: { ...res.restaurants[0], name: 'Sandbox Kitchen' },
        riders: res.riders.map((r) => ({
          ...r,
          lat: center.lat + (Math.random() - 0.5) * 0.008,
          lng: center.lng + (Math.random() - 0.5) * 0.008,
        })),
      });
      setOrder(null);
      setLastWebhook(null);
      setOffers([]);
      setIdempotencyKey(`idem-${Date.now().toString(36)}`);
      setLastActionLog('Provisioned 1 customer, 1 restaurant, and 2 online riders near Bengaluru center.');
      onToast('Sandbox trio ready!', 'success');
      onRefresh();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Provision failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  // Poll incoming offers for both sandbox riders
  const pollOffers = useCallback(async () => {
    if (!actors) return;
    try {
      const all = await Promise.all(
        actors.riders.map((r) => api.getRiderDetailedOffers(r.token, r.id).catch(() => ({ offers: [] }))),
      );
      setOffers(all[selectedRiderIdx]?.offers ?? []);
    } catch {
      // ignore
    }
  }, [actors, selectedRiderIdx]);

  useEffect(() => {
    if (!actors) return;
    pollOffers();
    const t = window.setInterval(pollOffers, 1500);
    return () => clearInterval(t);
  }, [actors, pollOffers]);

  // Keep sandbox order synced from ops snapshot
  useEffect(() => {
    if (!order || !snapshot) return;
    const found = snapshot.orders.find((o) => o.id === order.id);
    if (found) {
      setOrder({
        id: found.id,
        status: found.status,
        payment_status: found.payment_status,
        total: found.total,
      });
    }
  }, [snapshot, order?.id]);

  const handleError = (err: unknown, fallback: string) => {
    if (err instanceof ApiError) {
      setLastActionLog(`BLOCKED (${err.status} ${err.code}): ${err.message}`);
      onToast(`${err.status} ${err.code}: ${err.message}`, 'warn');
    } else {
      const msg = err instanceof Error ? err.message : fallback;
      setLastActionLog(`ERROR: ${msg}`);
      onToast(msg, 'error');
    }
  };

  const placeOrder = async (replay = false) => {
    if (!actors) return;
    setBusy('order');
    const keyToUse = replay ? idempotencyKey : idempotencyKey;
    try {
      const res = await api.createOrder(actors.customer.token, keyToUse, {
        restaurant_id: actors.restaurant.id,
        total: Number(total),
        items: [{ name: 'Tomato Tasting Box', qty: 1, price: Number(total) }],
        dropoff_location: { lat: 12.9785, lng: 77.6042 },
      });
      setOrder({
        id: res.id,
        status: res.status,
        payment_status: res.payment_status,
        total: res.total,
      });
      setLastActionLog(
        replay
          ? `Idempotency replay returned SAME order #${shortId(res.id)} (cached response!)`
          : `Created order #${shortId(res.id)} with Idempotency-Key: ${keyToUse}`,
      );
      onToast(replay ? 'Idempotent replay returned cached order!' : `Order #${shortId(res.id)} placed`, 'success');
      onRefresh();
    } catch (err) {
      handleError(err, 'Failed to place order');
    } finally {
      setBusy(null);
    }
  };

  const fireWebhook = async (replay = false) => {
    if (!order) return;
    setBusy('webhook');
    try {
      const eventId = replay && lastWebhook ? lastWebhook.event_id : `evt_${Date.now()}`;
      const res = await api.devSignAndSendWebhook({
        order_id: order.id,
        amount: order.total,
        event_id: eventId,
      });
      setLastWebhook({
        event_id: res.event_id,
        x_signature: res.x_signature,
        duplicate: res.duplicate,
      });
      if (!res.duplicate) {
        setOrder((prev) => (prev ? { ...prev, payment_status: 'PAID' } : prev));
      }
      setLastActionLog(
        res.duplicate
          ? `Duplicate webhook ${res.event_id} safely returned 200 OK (no reprocessing)`
          : `HMAC-SHA256 verified! Order #${shortId(order.id)} marked PAID`,
      );
      onToast(res.duplicate ? 'Duplicate webhook ignored (200 OK)' : 'Payment webhook verified & PAID!', 'success');
      onRefresh();
    } catch (err) {
      handleError(err, 'Webhook failed');
    } finally {
      setBusy(null);
    }
  };

  const transitionStatus = async (status: string, asRole: 'restaurant' | 'rider') => {
    if (!order || !actors) return;
    setBusy(status);
    try {
      const token =
        asRole === 'restaurant'
          ? actors.restaurant.token
          : activeRider?.token ?? adminToken ?? '';
      await api.transitionOrderStatus(token, order.id, status);
      setOrder((prev) => (prev ? { ...prev, status } : prev));
      setLastActionLog(
        status === 'READY'
          ? `Order #${shortId(order.id)} -> READY (BullMQ dispatch job enqueued!)`
          : `Order #${shortId(order.id)} -> ${status}`,
      );
      onToast(`Order transitioned to ${status}`, 'success');
      onRefresh();
      pollOffers();
    } catch (err) {
      handleError(err, `Failed transition to ${status}`);
    } finally {
      setBusy(null);
    }
  };

  const acceptOffer = async (offer: DetailedOffer) => {
    if (!activeRider) return;
    setBusy('accept');
    try {
      await api.acceptOffer(activeRider.token, activeRider.id, offer.offer_id);
      setLastActionLog(
        `ACID accept succeeded! Rider #${shortId(activeRider.id)} assigned to order #${shortId(offer.order_id)}`,
      );
      onToast('Offer accepted atomically!', 'success');
      pollOffers();
      onRefresh();
    } catch (err) {
      handleError(err, 'Accept failed');
    } finally {
      setBusy(null);
    }
  };

  const declineOffer = async (offer: DetailedOffer) => {
    if (!activeRider) return;
    setBusy('decline');
    try {
      await api.declineOffer(activeRider.token, activeRider.id, offer.offer_id);
      setLastActionLog(`Offer declined — BullMQ immediately cascaded to the next rider!`);
      onToast('Offer declined — cascaded to next rider', 'warn');
      pollOffers();
      onRefresh();
    } catch (err) {
      handleError(err, 'Decline failed');
    } finally {
      setBusy(null);
    }
  };

  const pingRiderAt = async (lat: number, lng: number) => {
    if (!activeRider) return;
    try {
      await api.sendRiderLocation(activeRider.token, activeRider.id, {
        lat,
        lng,
        speed_kmh: 28,
      });
      setActors((prev) =>
        prev
          ? {
              ...prev,
              riders: prev.riders.map((r, i) => (i === selectedRiderIdx ? { ...r, lat, lng } : r)),
            }
          : prev,
      );
      setLastActionLog(`Pinged Rider #${shortId(activeRider.id)} -> (${lat.toFixed(4)}, ${lng.toFixed(4)}) + ETA updated`);
      onToast(`GPS ping sent (${lat.toFixed(4)}, ${lng.toFixed(4)})`, 'success');
      onRefresh();
    } catch (err) {
      handleError(err, 'Ping failed');
    }
  };

  return (
    <div className="h-full pt-14 px-4 pb-4 overflow-y-auto flex flex-col gap-3">
      {/* Header Bar */}
      <div className="glass-panel rounded-2xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-white flex items-center gap-2">
            Interactive End-to-End Evaluator Sandbox
            <Badge tone="cyan">REAL API</Badge>
          </h2>
          <p className="text-xs text-slate-400 font-mono mt-0.5 truncate max-w-[680px]">
            &gt; {lastActionLog}
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={provision} disabled={busy === 'provision'}>
          <RefreshCw className={busy === 'provision' ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
          {actors ? 'Re-Provision Trio' : 'Provision Sandbox Actors'}
        </Button>
      </div>

      {/* 4 Interactive Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3 flex-1 min-h-0">
        {/* 1. Customer Card */}
        <div className="glass-panel rounded-2xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShoppingBag className="h-4 w-4 text-[#FF3B5C]" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">1. Customer</span>
            </div>
            <Badge tone={order ? 'emerald' : 'neutral'}>{order ? `#${shortId(order.id)}` : 'IDLE'}</Badge>
          </div>

          <div className="space-y-2.5 text-xs">
            <label className="block space-y-1">
              <span className="text-[10px] font-mono text-slate-400 flex items-center gap-1">
                <KeyRound className="h-3 w-3" /> Idempotency-Key
              </span>
              <div className="flex gap-1.5">
                <input
                  value={idempotencyKey}
                  onChange={(e) => setIdempotencyKey(e.target.value)}
                  className="flex-1 bg-white/[0.05] border border-white/10 rounded-lg px-2.5 py-1.5 font-mono text-[11px] text-white"
                />
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => setIdempotencyKey(`idem-${Date.now().toString(36)}`)}
                >
                  New
                </Button>
              </div>
            </label>

            <label className="block space-y-1">
              <span className="text-[10px] font-mono text-slate-400">Order Total ($)</span>
              <input
                type="number"
                step="0.5"
                value={total}
                onChange={(e) => setTotal(e.target.value)}
                className="w-full bg-white/[0.05] border border-white/10 rounded-lg px-2.5 py-1.5 font-mono text-xs text-white"
              />
            </label>
          </div>

          <div className="mt-auto space-y-2">
            <Button
              className="w-full"
              size="sm"
              disabled={!actors || busy !== null}
              onClick={() => placeOrder(false)}
            >
              Place Order (POST /api/orders)
            </Button>
            <Button
              className="w-full"
              size="sm"
              variant="secondary"
              disabled={!actors || !order || busy !== null}
              onClick={() => placeOrder(true)}
            >
              Replay Same Key (Idempotent)
            </Button>
          </div>
        </div>

        {/* 2. Payment Webhook Card */}
        <div className="glass-panel rounded-2xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CreditCard className="h-4 w-4 text-emerald-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">2. Payment HMAC</span>
            </div>
            <Badge tone={order?.payment_status === 'PAID' ? 'emerald' : 'amber'}>
              {order?.payment_status ?? 'NO ORDER'}
            </Badge>
          </div>

          <div className="rounded-xl bg-black/35 border border-white/[0.08] p-2.5 font-mono text-[10px] text-slate-300 space-y-1.5 break-all">
            <div className="text-slate-500 uppercase">X-Signature</div>
            <div className="text-emerald-300">
              {lastWebhook ? lastWebhook.x_signature : 't=<unix>,v1=<HMAC-SHA256>'}
            </div>
            <div className="text-slate-500 uppercase pt-1">Event ID</div>
            <div className="text-slate-200">{lastWebhook?.event_id ?? '—'}</div>
          </div>

          <div className="mt-auto space-y-2">
            <Button
              className="w-full"
              size="sm"
              variant="emerald"
              disabled={!order || busy !== null}
              onClick={() => fireWebhook(false)}
            >
              Fire Signed Webhook
            </Button>
            <Button
              className="w-full"
              size="sm"
              variant="secondary"
              disabled={!order || !lastWebhook || busy !== null}
              onClick={() => fireWebhook(true)}
            >
              Replay Duplicate Event
            </Button>
          </div>
        </div>

        {/* 3. Restaurant KDS Card */}
        <div className="glass-panel rounded-2xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <UtensilsCrossed className="h-4 w-4 text-amber-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">3. Restaurant KDS</span>
            </div>
            <Badge tone={order?.status === 'READY' ? 'cyan' : 'neutral'}>
              {order?.status ?? 'WAITING'}
            </Badge>
          </div>

          <div className="rounded-xl bg-white/[0.03] border border-white/[0.08] p-3 text-xs text-slate-300 space-y-1">
            <div className="font-semibold text-white">State Machine Guard</div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Try clicking <span className="text-amber-300 font-medium">Accept Order</span> before paying to verify the strict <span className="font-mono text-rose-300">409 PAYMENT_REQUIRED</span> guard.
            </p>
          </div>

          <div className="mt-auto space-y-2">
            <Button
              className="w-full"
              size="sm"
              variant="amber"
              disabled={!order || busy !== null}
              onClick={() => transitionStatus('ACCEPTED', 'restaurant')}
            >
              Accept Order (PLACED → ACCEPTED)
            </Button>
            <Button
              className="w-full"
              size="sm"
              variant="cyan"
              disabled={!order || order.status !== 'ACCEPTED' || busy !== null}
              onClick={() => transitionStatus('READY', 'restaurant')}
            >
              Mark Ready (Enqueue Dispatch)
            </Button>
          </div>
        </div>

        {/* 4. Rider App Card */}
        <div className="glass-panel rounded-2xl p-4 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Bike className="h-4 w-4 text-cyan-400" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">4. Rider App</span>
            </div>
            {actors && (
              <div className="flex gap-1">
                {actors.riders.map((_, idx) => (
                  <button
                    key={idx}
                    onClick={() => setSelectedRiderIdx(idx)}
                    className={`px-2 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                      selectedRiderIdx === idx
                        ? 'bg-cyan-500/25 border-cyan-400 text-cyan-200'
                        : 'bg-white/[0.04] border-white/10 text-slate-400'
                    }`}
                  >
                    R{idx + 1}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Incoming Offer Card with 30s Radial Countdown */}
          <div className="space-y-2">
            {offers.length === 0 ? (
              <div className="rounded-xl border border-dashed border-white/15 p-3 text-center text-[11px] text-slate-400">
                No pending offers for Rider {selectedRiderIdx + 1}
              </div>
            ) : (
              offers.map((offer) => (
                <div
                  key={offer.offer_id}
                  className="rounded-xl bg-amber-500/10 border border-amber-500/35 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11px] font-bold text-white truncate">
                        Order #{shortId(offer.order_id)}
                      </div>
                      <div className="text-[10px] font-mono text-amber-200">
                        {offer.distance_km?.toFixed(2) ?? '?'} km • ${offer.order_total.toFixed(2)}
                      </div>
                    </div>
                    <CountdownRing expiresAt={offer.expires_at} />
                  </div>
                  <div className="flex gap-1.5">
                    <Button
                      className="flex-1"
                      size="xs"
                      variant="emerald"
                      disabled={busy !== null}
                      onClick={() => acceptOffer(offer)}
                    >
                      <CheckCircle2 className="h-3 w-3" /> Accept
                    </Button>
                    <Button
                      className="flex-1"
                      size="xs"
                      variant="danger"
                      disabled={busy !== null}
                      onClick={() => declineOffer(offer)}
                    >
                      <XCircle className="h-3 w-3" /> Decline
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Pickup / Delivered buttons */}
          <div className="flex gap-1.5">
            <Button
              className="flex-1"
              size="xs"
              variant="cyan"
              disabled={!order || order.status !== 'READY' || busy !== null}
              onClick={() => transitionStatus('PICKED_UP', 'rider')}
            >
              Picked Up
            </Button>
            <Button
              className="flex-1"
              size="xs"
              variant="emerald"
              disabled={!order || order.status !== 'PICKED_UP' || busy !== null}
              onClick={() => transitionStatus('DELIVERED', 'rider')}
            >
              Delivered
            </Button>
          </div>

          {/* Mini Click-to-Ping Map */}
          <div className="relative h-36 rounded-xl overflow-hidden border border-white/10 mt-auto">
            <CityMap
              riders={
                activeRider
                  ? [
                      {
                        id: activeRider.id,
                        name: `Rider ${selectedRiderIdx + 1}`,
                        lat: activeRider.lat,
                        lng: activeRider.lng,
                        speed_kmh: 28,
                        capacity: activeRider.capacity,
                        active_load: 0,
                        is_online: true,
                        last_ping_at: null,
                      },
                    ]
                  : []
              }
              restaurants={
                actors
                  ? [{ id: actors.restaurant.id, name: 'Kitchen', lat: 12.9716, lng: 77.5946 }]
                  : []
              }
              orders={[]}
              offers={[]}
              showSurgeHeatmap={false}
              zoom={13}
              onMapClick={pingRiderAt}
            />
            <div className="pointer-events-none absolute top-1.5 left-1.5 px-2 py-0.5 rounded bg-black/70 text-[9px] font-mono text-cyan-300 flex items-center gap-1">
              <MapPin className="h-2.5 w-2.5" />
              Click map to ping GPS
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
