import { useState } from 'react';
import {
  Flame,
  Play,
  Square,
  UserPlus,
  WifiOff,
  Zap,
  Layers,
} from 'lucide-react';
import { api } from '../../lib/api';
import type { SimulatorStatus } from '../../types/api';
import { Button } from '../ui/primitives';

interface SimulatorDockProps {
  adminToken: string | null;
  simStatus: SimulatorStatus | null;
  showSurgeHeatmap: boolean;
  onToggleSurgeHeatmap: () => void;
  onActionComplete: () => void;
  onToast: (msg: string, tone?: 'success' | 'warn' | 'error') => void;
}

export function SimulatorDock({
  adminToken,
  simStatus,
  showSurgeHeatmap,
  onToggleSurgeHeatmap,
  onActionComplete,
  onToast,
}: SimulatorDockProps) {
  const [busy, setBusy] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1.5);

  const run = async (key: string, fn: () => Promise<void>) => {
    if (!adminToken && key !== 'seed') {
      onToast('Backend admin token not ready yet', 'warn');
      return;
    }
    setBusy(key);
    try {
      await fn();
      onActionComplete();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Action failed', 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="glass-panel rounded-2xl p-2.5 flex flex-wrap items-center gap-2 max-w-full">
      <div className="flex items-center gap-1.5 px-2 border-r border-white/10">
        <Zap className="h-3.5 w-3.5 text-[#FF3B5C]" />
        <span className="text-[10px] font-mono uppercase tracking-widest text-slate-300 font-semibold">
          Control Dock
        </span>
      </div>

      {/* Seed Actors */}
      <Button
        size="sm"
        variant="secondary"
        disabled={busy !== null}
        onClick={() =>
          run('seed', async () => {
            await api.seedActors({
              riders: 12,
              restaurants: 4,
              customers: 6,
              near: { lat: 12.9716, lng: 77.5946 },
              rider_capacity: 2,
              spread_km: 2.2,
            });
            onToast('Seeded 12 riders, 4 restaurants & 6 customers online in Redis GEO', 'success');
          })
        }
      >
        <UserPlus className="h-3.5 w-3.5" />
        {busy === 'seed' ? 'Seeding...' : 'Seed Actors'}
      </Button>

      {/* Start / Stop Simulation */}
      {simStatus?.running ? (
        <Button
          size="sm"
          variant="danger"
          disabled={busy !== null}
          onClick={() =>
            run('stop', async () => {
              await api.stopSimulator(adminToken!);
              onToast('City simulator stopped', 'warn');
            })
          }
        >
          <Square className="h-3.5 w-3.5 fill-current" />
          Stop Sim ({simStatus.orders_delivered}/{simStatus.target_orders})
        </Button>
      ) : (
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={busy !== null}
            onClick={() =>
              run('sim-quick', async () => {
                await api.startSimulator(adminToken!, { riders: 30, orders: 40, speed });
                onToast('Launched live city sim: 30 riders / 40 orders', 'success');
              })
            }
          >
            <Play className="h-3.5 w-3.5 fill-current" />
            {busy === 'sim-quick' ? 'Starting...' : 'Run Sim (30/40)'}
          </Button>
          <Button
            size="sm"
            variant="emerald"
            disabled={busy !== null}
            onClick={() =>
              run('sim-full', async () => {
                await api.startSimulator(adminToken!, { riders: 100, orders: 200, speed });
                onToast('Launched FULL city stress sim: 100 moving riders / 200 orders', 'success');
              })
            }
          >
            <Play className="h-3.5 w-3.5" />
            Stress 100/200
          </Button>
        </>
      )}

      {/* Speed Slider */}
      <div className="hidden md:flex items-center gap-2 px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.08]">
        <span className="text-[10px] font-mono text-slate-400">SPD</span>
        <input
          type="range"
          min="0.5"
          max="4"
          step="0.5"
          value={speed}
          onChange={(e) => {
            const val = Number(e.target.value);
            setSpeed(val);
            if (simStatus?.running && adminToken) {
              api.setSimulatorSpeed(adminToken, val).catch(() => {});
            }
          }}
          className="w-16 accent-[#FF3B5C] cursor-pointer"
        />
        <span className="text-[10px] font-mono text-white w-6 text-right">{speed}x</span>
      </div>

      <div className="h-5 w-px bg-white/10 hidden sm:block" />

      {/* Fault Injection */}
      <Button
        size="sm"
        variant="amber"
        disabled={busy !== null}
        onClick={() =>
          run('surge', async () => {
            const res = await api.injectSurgeFault(adminToken!);
            onToast(`Injected ${res.multiplier}x Surge Spike in zone ${res.zone}`, 'warn');
          })
        }
      >
        <Flame className="h-3.5 w-3.5" />
        Surge Spike
      </Button>

      <Button
        size="sm"
        variant="secondary"
        disabled={busy !== null}
        onClick={() =>
          run('offline', async () => {
            const res = await api.injectRiderOfflineFault(adminToken!);
            if (res.rider_id) {
              onToast(`Evicted rider ${res.rider_id.slice(0, 8)} offline`, 'warn');
            } else {
              onToast('No online rider to evict', 'warn');
            }
          })
        }
      >
        <WifiOff className="h-3.5 w-3.5" />
        Rider Offline
      </Button>

      {/* Surge Heatmap Toggle */}
      <Button
        size="sm"
        variant={showSurgeHeatmap ? 'cyan' : 'ghost'}
        onClick={onToggleSurgeHeatmap}
      >
        <Layers className="h-3.5 w-3.5" />
        Heatmap
      </Button>
    </div>
  );
}
