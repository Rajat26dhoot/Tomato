import { redis } from './client.js';
import { REDIS_KEYS, SURGE_WINDOW_MS } from '../geo/constants.js';
import { decodeGeohashCenter, encodeGeohash } from '../geo/math.js';

const ACTIVE_ZONES_KEY = 'surge:active_zones';

export async function recordDemandInZone(lat: number, lng: number, orderId: string): Promise<string> {
  const zone = encodeGeohash(lat, lng, 5);
  const now = Date.now();
  const cutoff = now - SURGE_WINDOW_MS;
  const orderKey = `${REDIS_KEYS.SURGE_ORDERS_PREFIX}${zone}`;

  const pipeline = redis.pipeline();
  pipeline.zadd(orderKey, now, orderId);
  pipeline.zremrangebyscore(orderKey, 0, cutoff);
  pipeline.expire(orderKey, 600);
  pipeline.sadd(ACTIVE_ZONES_KEY, zone);
  await pipeline.exec();

  return zone;
}

export async function recordRiderInZone(lat: number, lng: number, riderId: string): Promise<string> {
  const zone = encodeGeohash(lat, lng, 5);
  const now = Date.now();
  const cutoff = now - SURGE_WINDOW_MS;
  const riderKey = `${REDIS_KEYS.SURGE_RIDERS_PREFIX}${zone}`;

  const pipeline = redis.pipeline();
  pipeline.zadd(riderKey, now, riderId);
  pipeline.zremrangebyscore(riderKey, 0, cutoff);
  pipeline.expire(riderKey, 600);
  pipeline.sadd(ACTIVE_ZONES_KEY, zone);
  await pipeline.exec();

  return zone;
}

export async function injectSurgeSpike(lat: number, lng: number, multiplier = 2.2, ttlSeconds = 180): Promise<{ zone: string; multiplier: number }> {
  const zone = encodeGeohash(lat, lng, 5);
  const clamped = Math.max(1.0, Math.min(2.5, multiplier));
  await redis.set(`${REDIS_KEYS.SURGE_SPIKE_PREFIX}${zone}`, String(clamped), 'EX', ttlSeconds);
  await redis.sadd(ACTIVE_ZONES_KEY, zone);
  return { zone, multiplier: clamped };
}

export async function getZoneSurgeMultiplier(lat: number, lng: number): Promise<number> {
  const zone = encodeGeohash(lat, lng, 5);
  const spikeVal = await redis.get(`${REDIS_KEYS.SURGE_SPIKE_PREFIX}${zone}`);
  const now = Date.now();
  const cutoff = now - SURGE_WINDOW_MS;

  const orderKey = `${REDIS_KEYS.SURGE_ORDERS_PREFIX}${zone}`;
  const riderKey = `${REDIS_KEYS.SURGE_RIDERS_PREFIX}${zone}`;

  const pipeline = redis.pipeline();
  pipeline.zremrangebyscore(orderKey, 0, cutoff);
  pipeline.zcard(orderKey);
  pipeline.zremrangebyscore(riderKey, 0, cutoff);
  pipeline.zcard(riderKey);
  const results = await pipeline.exec();

  const demand = Number(results?.[1]?.[1] ?? 0);
  const supply = Math.max(1, Number(results?.[3]?.[1] ?? 0));
  const ratio = demand / supply;

  let calculated = 1.0;
  if (ratio > 1.0) {
    calculated = Math.min(2.5, Number((1.0 + (ratio - 1.0) * 0.4).toFixed(2)));
  }

  if (spikeVal) {
    const spike = Number(spikeVal);
    if (Number.isFinite(spike)) {
      return Math.max(calculated, Math.min(2.5, spike));
    }
  }
  return calculated;
}

export interface SurgeZoneCell {
  zone: string;
  lat: number;
  lng: number;
  demand: number;
  supply: number;
  multiplier: number;
  spiked: boolean;
}

export async function getAllSurgeZones(): Promise<{ averageMultiplier: number; zones: SurgeZoneCell[] }> {
  const zones = await redis.smembers(ACTIVE_ZONES_KEY);
  if (zones.length === 0) {
    return { averageMultiplier: 1.0, zones: [] };
  }

  const now = Date.now();
  const cutoff = now - SURGE_WINDOW_MS;
  const pipeline = redis.pipeline();

  for (const z of zones) {
    pipeline.zremrangebyscore(`${REDIS_KEYS.SURGE_ORDERS_PREFIX}${z}`, 0, cutoff);
    pipeline.zcard(`${REDIS_KEYS.SURGE_ORDERS_PREFIX}${z}`);
    pipeline.zremrangebyscore(`${REDIS_KEYS.SURGE_RIDERS_PREFIX}${z}`, 0, cutoff);
    pipeline.zcard(`${REDIS_KEYS.SURGE_RIDERS_PREFIX}${z}`);
    pipeline.get(`${REDIS_KEYS.SURGE_SPIKE_PREFIX}${z}`);
  }

  const res = await pipeline.exec();
  const cells: SurgeZoneCell[] = [];

  for (let i = 0; i < zones.length; i++) {
    const zone = zones[i];
    const base = i * 5;
    const demand = Number(res?.[base + 1]?.[1] ?? 0);
    const supply = Number(res?.[base + 3]?.[1] ?? 0);
    const spikeRaw = res?.[base + 4]?.[1] as string | null;

    if (demand === 0 && supply === 0 && !spikeRaw) {
      continue;
    }

    const ratio = demand / Math.max(1, supply);
    let multiplier = ratio > 1.0 ? Math.min(2.5, Number((1.0 + (ratio - 1.0) * 0.4).toFixed(2))) : 1.0;
    const spiked = Boolean(spikeRaw);
    if (spikeRaw) {
      const s = Number(spikeRaw);
      if (Number.isFinite(s)) multiplier = Math.max(multiplier, Math.min(2.5, s));
    }

    const center = decodeGeohashCenter(zone);
    cells.push({
      zone,
      lat: center.lat,
      lng: center.lng,
      demand,
      supply,
      multiplier,
      spiked,
    });
  }

  const averageMultiplier =
    cells.length === 0
      ? 1.0
      : Number((cells.reduce((acc, c) => acc + c.multiplier, 0) / cells.length).toFixed(2));

  return { averageMultiplier, zones: cells };
}
