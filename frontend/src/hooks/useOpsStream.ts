import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE, api } from '../lib/api';
import type { AuditLogEntry, OpsSnapshot, SimulatorStatus } from '../types/api';

export function useOpsStream() {
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<OpsSnapshot | null>(null);
  const [simStatus, setSimStatus] = useState<SimulatorStatus | null>(null);
  const [liveAudit, setLiveAudit] = useState<AuditLogEntry[]>([]);
  const [sseConnected, setSseConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const refreshTimerRef = useRef<number | null>(null);

  const fetchSnapshot = useCallback(async (token: string) => {
    try {
      const [snap, sim] = await Promise.all([
        api.getOpsSnapshot(token),
        api.getSimulatorStatus(token),
      ]);
      setSnapshot(snap);
      setSimStatus(sim);
      setLiveAudit((prev) => (prev.length === 0 ? snap.audit_logs : prev));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reach Tomato backend');
    } finally {
      setLoading(false);
    }
  }, []);

  const refresh = useCallback(async () => {
    if (adminToken) {
      await fetchSnapshot(adminToken);
    }
  }, [adminToken, fetchSnapshot]);

  // Bootstrap admin token for command center
  useEffect(() => {
    let active = true;
    api
      .getAdminToken()
      .then(({ token }) => {
        if (!active) return;
        setAdminToken(token);
        fetchSnapshot(token);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Backend offline — start backend on :3000');
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fetchSnapshot]);

  // Poll snapshot every 2.5s for crisp live map & KPIs
  useEffect(() => {
    if (!adminToken) return;
    refreshTimerRef.current = window.setInterval(() => {
      fetchSnapshot(adminToken);
    }, 2500);
    return () => {
      if (refreshTimerRef.current) clearInterval(refreshTimerRef.current);
    };
  }, [adminToken, fetchSnapshot]);

  // Connect live SSE ops stream for instant audit events & rider location updates
  useEffect(() => {
    if (!adminToken) return;
    const url = `${API_BASE}/api/ops/stream?token=${encodeURIComponent(adminToken)}`;
    const es = new EventSource(url);

    es.onopen = () => setSseConnected(true);
    es.onerror = () => setSseConnected(false);

    es.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data) as { type: string; data: Record<string, unknown> };
        if (msg.type === 'audit') {
          const entry = msg.data as unknown as AuditLogEntry;
          setLiveAudit((prev) => [entry, ...prev].slice(0, 150));
        } else if (msg.type === 'rider_location') {
          const d = msg.data as {
            rider_id: string;
            lat: number;
            lng: number;
            speed_kmh: number;
            active_load: number;
            capacity: number;
          };
          setSnapshot((prev) => {
            if (!prev) return prev;
            const nextRiders = prev.riders.map((r) =>
              r.id === d.rider_id
                ? {
                    ...r,
                    lat: d.lat,
                    lng: d.lng,
                    speed_kmh: d.speed_kmh,
                    active_load: d.active_load,
                    is_online: true,
                  }
                : r,
            );
            return { ...prev, riders: nextRiders };
          });
        } else if (msg.type === 'rider_offline') {
          const d = msg.data as { rider_id: string };
          setSnapshot((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              riders: prev.riders.map((r) =>
                r.id === d.rider_id ? { ...r, is_online: false } : r,
              ),
            };
          });
        }
      } catch {
        // ignore malformed event
      }
    };

    return () => {
      es.close();
      setSseConnected(false);
    };
  }, [adminToken]);

  return {
    adminToken,
    snapshot,
    simStatus,
    liveAudit: liveAudit.length > 0 ? liveAudit : snapshot?.audit_logs ?? [],
    sseConnected,
    error,
    loading,
    refresh,
  };
}
