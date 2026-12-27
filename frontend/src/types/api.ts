export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID';

export type DelayClassification =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'DISPATCH_TIMEOUT_CASCADE'
  | 'RIDER_OFFLINE'
  | 'TRANSIT_DELAY';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OpsKpis {
  active_orders: number;
  delivered_orders: number;
  total_orders: number;
  online_riders: number;
  total_riders: number;
  pending_offers: number;
  median_dispatch_latency_ms: number;
  p95_dispatch_latency_ms: number;
  batched_orders_pct: number;
  surge_index: number;
  race_conflicts_blocked: number;
  offer_timeouts_cascaded: number;
  invariant_violations: number;
}

export interface OpsRider {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  speed_kmh: number;
  capacity: number;
  active_load: number;
  is_online: boolean;
  last_ping_at: string | null;
}

export interface OpsRestaurant {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export interface OpsOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  restaurant_name: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  pickup_location: LatLng;
  dropoff_location: LatLng;
  batch_id: string | null;
  eta_seconds: number | null;
  surge_multiplier: number;
  created_at: string;
  updated_at: string;
}

export interface OpsOffer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  distance_km: number | null;
  batch_candidate: boolean;
  expires_at: string;
}

export interface SurgeZone {
  zone: string;
  lat: number;
  lng: number;
  demand: number;
  supply: number;
  multiplier: number;
  spiked: boolean;
}

export interface AuditLogEntry {
  id?: string;
  category: string;
  event_type: string;
  severity: 'info' | 'warn' | 'error' | 'success';
  order_id?: string | null;
  rider_id?: string | null;
  message: string;
  metadata?: Record<string, unknown>;
  created_at: string;
}

export interface OpsSnapshot {
  kpis: OpsKpis;
  throughput: Array<{ time: string; orders: number }>;
  surge_zones: SurgeZone[];
  riders: OpsRider[];
  restaurants: OpsRestaurant[];
  orders: OpsOrder[];
  active_offers: OpsOffer[];
  audit_logs: AuditLogEntry[];
  timestamp: string;
}

export interface TrackEventPayload {
  order_id: string;
  status: OrderStatus;
  payment_status?: PaymentStatus;
  rider_id: string | null;
  rider_location: LatLng | null;
  pickup_location?: LatLng;
  dropoff_location?: LatLng;
  batch_id?: string | null;
  eta_seconds: number | null;
  speed_kmh?: number;
  updated_at: string;
}

export interface SupportAskResponse {
  answer: string;
  grounded_status: string;
  eta_seconds: number | null;
  delay_classification: DelayClassification;
  tools_called: string[];
  provider: string;
}

export interface DetailedOffer {
  offer_id: string;
  order_id: string;
  attempt_no: number;
  radius_km: number;
  distance_km: number | null;
  batch_candidate: boolean;
  batch_id: string | null;
  score: number | null;
  expires_at: string;
  created_at: string;
  restaurant_name: string;
  pickup_location: LatLng;
  dropoff_location: LatLng;
  order_total: number;
  surge_multiplier: number;
}

export interface SimulatorStatus {
  running: boolean;
  riders_count: number;
  target_orders: number;
  orders_created: number;
  orders_delivered: number;
  speed: number;
  started_at: string | null;
}
