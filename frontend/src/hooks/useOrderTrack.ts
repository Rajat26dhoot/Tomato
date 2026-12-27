import { useEffect, useState } from 'react';
import { API_BASE } from '../lib/api';
import type { TrackEventPayload } from '../types/api';

export function useOrderTrack(orderId: string | null, token: string | null) {
  const [tracking, setTracking] = useState<TrackEventPayload | null>(null);
  const [events, setEvents] = useState<TrackEventPayload[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    setTracking(null);
    setEvents([]);
    if (!orderId || !token) {
      setConnected(false);
      return;
    }

    const url = `${API_BASE}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`;
    const es = new EventSource(url);

    const handlePayload = (rawData: string) => {
      try {
        const payload = JSON.parse(rawData) as TrackEventPayload;
        setTracking((prev) => ({
          ...prev,
          ...payload,
          pickup_location: payload.pickup_location ?? prev?.pickup_location,
          dropoff_location: payload.dropoff_location ?? prev?.dropoff_location,
          rider_location: payload.rider_location ?? prev?.rider_location ?? null,
        }));
        setEvents((prev) => [payload, ...prev].slice(0, 30));
      } catch {
        // ignore
      }
    };

    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener('snapshot', (e) => handlePayload((e as MessageEvent).data));
    es.addEventListener('update', (e) => handlePayload((e as MessageEvent).data));

    return () => {
      es.close();
      setConnected(false);
    };
  }, [orderId, token]);

  return { tracking, events, connected };
}
