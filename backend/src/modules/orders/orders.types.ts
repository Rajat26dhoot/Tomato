import type { OrderStatus, PaymentStatus } from '../../shared/db/schema.js';

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: Array<{ name: string; qty: number; price: number }>;
  pickup_location: { lat: number; lng: number };
  dropoff_location: { lat: number; lng: number };
  batch_id: string | null;
  eta_seconds: number | null;
  surge_multiplier: number;
  version: number;
  ready_at: string | null;
  created_at: string;
  updated_at: string;
  restaurant?: {
    id: string;
    name: string;
    lat: number;
    lng: number;
  };
  assigned_rider?: {
    id: string;
    name: string;
    lat: number | null;
    lng: number | null;
    capacity: number;
    active_load: number;
    is_online: boolean;
  } | null;
}

export const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
