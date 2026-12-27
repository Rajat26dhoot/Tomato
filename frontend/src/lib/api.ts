import type {
  DetailedOffer,
  OpsSnapshot,
  SimulatorStatus,
  SupportAskResponse,
} from '../types/api';

// In dev, Vite proxies /api, /docs, /health to localhost:3000.
// In production builds, VITE_API_URL can point directly to the backend host.
export const API_BASE =
  (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ||
  (window.location.port === '5173' ? '' : 'http://localhost:3000');

export class ApiError extends Error {
  status: number;
  code: string;
  details: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    // non-json response
  }

  if (!res.ok) {
    const errObj = json.error as { code?: string; message?: string; details?: Record<string, unknown> } | undefined;
    throw new ApiError(
      res.status,
      errObj?.code || `HTTP_${res.status}`,
      errObj?.message || `Request failed with status ${res.status}`,
      errObj?.details || {},
    );
  }

  return json as unknown as T;
}

export const api = {
  getAdminToken: () => request<{ token: string }>('/api/eval/admin-token', { method: 'POST' }),

  seedActors: (payload: {
    riders: number;
    restaurants: number;
    customers: number;
    near: { lat: number; lng: number };
    rider_capacity: number;
    spread_km?: number;
  }) =>
    request<{
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    }>('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getOpsSnapshot: (token: string) => request<OpsSnapshot>('/api/ops/snapshot', {}, token),

  getSimulatorStatus: (token: string) => request<SimulatorStatus>('/api/ops/simulator/status', {}, token),

  startSimulator: (token: string, payload: { riders: number; orders: number; speed: number }) =>
    request<SimulatorStatus>(
      '/api/ops/simulator/start',
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),

  stopSimulator: (token: string) =>
    request<SimulatorStatus>('/api/ops/simulator/stop', { method: 'POST' }, token),

  setSimulatorSpeed: (token: string, speed: number) =>
    request<SimulatorStatus>(
      '/api/ops/simulator/speed',
      { method: 'POST', body: JSON.stringify({ speed }) },
      token,
    ),

  injectSurgeFault: (token: string) =>
    request<{ zone: string; multiplier: number }>('/api/ops/fault/surge', { method: 'POST' }, token),

  injectRiderOfflineFault: (token: string) =>
    request<{ rider_id: string | null }>('/api/ops/fault/rider-offline', { method: 'POST' }, token),

  createOrder: (
    token: string,
    idempotencyKey: string,
    payload: {
      restaurant_id: string;
      total: number;
      items?: Array<{ name: string; qty: number; price: number }>;
      dropoff_location: { lat: number; lng: number };
    },
  ) =>
    request<{ id: string; status: string; total: number; payment_status: string; eta_seconds: number | null }>(
      '/api/orders',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(payload),
      },
      token,
    ),

  transitionOrderStatus: (token: string, orderId: string, status: string) =>
    request<Record<string, unknown>>(
      `/api/orders/${orderId}/status`,
      { method: 'POST', body: JSON.stringify({ status }) },
      token,
    ),

  getOrderTimeline: (token: string, orderId: string) =>
    request<{
      order_id: string;
      timeline: Array<{
        id: string;
        from_status: string | null;
        to_status: string;
        actor_id: string;
        metadata: Record<string, unknown>;
        created_at: string;
      }>;
    }>(`/api/orders/${orderId}/timeline`, {}, token),

  devSignAndSendWebhook: (payload: { order_id: string; amount: number; event_id?: string }) =>
    request<{
      ok: boolean;
      duplicate: boolean;
      event_id: string;
      x_signature: string;
      payload: Record<string, unknown>;
    }>('/api/payments/dev-sign-and-send', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getRiderDetailedOffers: (token: string, riderId: string) =>
    request<{ offers: DetailedOffer[] }>(`/api/riders/${riderId}/offers/detailed`, {}, token),

  acceptOffer: (token: string, riderId: string, offerId: string) =>
    request<Record<string, unknown>>(
      `/api/riders/${riderId}/offers/${offerId}/accept`,
      { method: 'POST' },
      token,
    ),

  declineOffer: (token: string, riderId: string, offerId: string) =>
    request<Record<string, unknown>>(
      `/api/riders/${riderId}/offers/${offerId}/decline`,
      { method: 'POST' },
      token,
    ),

  sendRiderLocation: (
    token: string,
    riderId: string,
    payload: { lat: number; lng: number; speed_kmh?: number },
  ) =>
    request<Record<string, unknown>>(
      `/api/riders/${riderId}/location`,
      { method: 'POST', body: JSON.stringify(payload) },
      token,
    ),

  askSupport: (token: string, orderId: string, question: string) =>
    request<SupportAskResponse>(
      '/api/support/ask',
      { method: 'POST', body: JSON.stringify({ order_id: orderId, question }) },
      token,
    ),
};
