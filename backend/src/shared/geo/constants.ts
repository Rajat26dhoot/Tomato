// Default city center: Bengaluru (Indiranagar / Koramangala / MG Road corridor)
export const DEFAULT_CITY_CENTER = {
  lat: 12.9716,
  lng: 77.5946,
};

const TEST_PREFIX = process.env.NODE_ENV === 'test' ? 'test:' : '';

export const REDIS_KEYS = {
  RIDERS_GEO: `${TEST_PREFIX}riders:geo`,
  RIDERS_LAST_SEEN: `${TEST_PREFIX}riders:last_seen`,
  RIDER_HEARTBEAT_PREFIX: `${TEST_PREFIX}rider:heartbeat:`,
  RIDER_META_PREFIX: `${TEST_PREFIX}rider:meta:`,
  RIDER_PG_SYNC_PREFIX: `${TEST_PREFIX}rider:pgsync:`,
  RIDER_ACTIVE_ORDERS_PREFIX: `${TEST_PREFIX}rider:active_orders:`,
  ORDER_LIVE_PREFIX: `${TEST_PREFIX}order:live:`,
  SURGE_ORDERS_PREFIX: `${TEST_PREFIX}surge:zone:orders:`,
  SURGE_RIDERS_PREFIX: `${TEST_PREFIX}surge:zone:riders:`,
  SURGE_SPIKE_PREFIX: `${TEST_PREFIX}surge:spike:`,
  RATE_LIMIT_PREFIX: `${TEST_PREFIX}ratelimit:`,
  ORDER_TRACK_CHANNEL_PREFIX: `${TEST_PREFIX}order:track:`,
  OPS_EVENTS_CHANNEL: `${TEST_PREFIX}ops:events`,
  METRICS_DISPATCH_LATENCIES: `${TEST_PREFIX}metrics:dispatch_latencies`,
  METRICS_RACE_BLOCKS: `${TEST_PREFIX}metrics:race_blocks`,
  METRICS_OFFER_TIMEOUTS: `${TEST_PREFIX}metrics:offer_timeouts`,
} as const;

export const SURGE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_SPEED_KMH = 26;
export const AVERAGE_PREP_SECONDS = 240;
export const HANDOFF_BUFFER_SECONDS = 90;
