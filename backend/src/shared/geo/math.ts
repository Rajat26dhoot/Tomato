import { DEFAULT_SPEED_KMH, HANDOFF_BUFFER_SECONDS } from './constants.js';

const EARTH_RADIUS_KM = 6371;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

export interface LatLng {
  lat: number;
  lng: number;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function estimateEtaSeconds(
  from: LatLng,
  to: LatLng,
  speedKmh?: number | null,
  extraBufferSeconds = HANDOFF_BUFFER_SECONDS,
): number {
  const distanceKm = haversineKm(from, to);
  // City road factor ~1.25x straight-line distance
  const roadDistanceKm = distanceKm * 1.25;
  const effectiveSpeed = Math.max(10, Math.min(60, speedKmh && speedKmh > 0 ? speedKmh : DEFAULT_SPEED_KMH));
  const travelSeconds = (roadDistanceKm / effectiveSpeed) * 3600;
  return Math.max(30, Math.round(travelSeconds + extraBufferSeconds));
}

export function encodeGeohash(lat: number, lng: number, precision = 5): string {
  let idx = 0;
  let bit = 0;
  let evenBit = true;
  let geohash = '';
  let latMin = -90,
    latMax = 90;
  let lngMin = -180,
    lngMax = 180;

  while (geohash.length < precision) {
    if (evenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        idx = idx * 2 + 1;
        lngMin = mid;
      } else {
        idx = idx * 2;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        idx = idx * 2 + 1;
        latMin = mid;
      } else {
        idx = idx * 2;
        latMax = mid;
      }
    }
    evenBit = !evenBit;
    if (++bit === 5) {
      geohash += BASE32.charAt(idx);
      bit = 0;
      idx = 0;
    }
  }
  return geohash;
}

export function decodeGeohashCenter(geohash: string): LatLng {
  let evenBit = true;
  let latMin = -90,
    latMax = 90;
  let lngMin = -180,
    lngMax = 180;

  for (const ch of geohash) {
    const idx = BASE32.indexOf(ch);
    if (idx === -1) break;
    for (let n = 4; n >= 0; n--) {
      const bitN = (idx >> n) & 1;
      if (evenBit) {
        const mid = (lngMin + lngMax) / 2;
        if (bitN === 1) lngMin = mid;
        else lngMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (bitN === 1) latMin = mid;
        else latMax = mid;
      }
      evenBit = !evenBit;
    }
  }
  return {
    lat: (latMin + latMax) / 2,
    lng: (lngMin + lngMax) / 2,
  };
}

/**
 * Generates a random coordinate uniformly within radiusKm of center.
 */
export function randomNearbyPoint(center: LatLng, radiusKm: number): LatLng {
  const r = radiusKm * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  const dLat = (r * Math.cos(theta)) / 111.32;
  const dLng = (r * Math.sin(theta)) / (111.32 * Math.cos((center.lat * Math.PI) / 180));
  return {
    lat: Number((center.lat + dLat).toFixed(6)),
    lng: Number((center.lng + dLng).toFixed(6)),
  };
}

/**
 * Computes combined dropoff detour when batching a second order onto a rider carrying an active order.
 */
export function computeBatchDetourKm(
  riderPos: LatLng,
  existingPickup: LatLng,
  existingDropoff: LatLng,
  existingPickedUp: boolean,
  newPickup: LatLng,
  newDropoff: LatLng,
): { restaurantProximityKm: number; detourKm: number } {
  const anchor = existingPickedUp ? riderPos : existingPickup;
  const restaurantProximityKm = haversineKm(anchor, newPickup);

  const soloExisting = haversineKm(anchor, existingDropoff);
  // Best 2-stop dropoff sequence from newPickup (or existingPickup)
  const routeA =
    haversineKm(anchor, newPickup) +
    haversineKm(newPickup, existingDropoff) +
    haversineKm(existingDropoff, newDropoff);
  const routeB =
    haversineKm(anchor, newPickup) +
    haversineKm(newPickup, newDropoff) +
    haversineKm(newDropoff, existingDropoff);

  const combined = Math.min(routeA, routeB);
  const soloNew = haversineKm(newPickup, newDropoff);
  const detourKm = Math.max(0, combined - (soloExisting + soloNew) * 0.5 - soloExisting * 0.5);

  // Also compute pure additional km over doing orders sequentially vs separately
  const pureDetourKm = Math.max(
    0,
    Math.min(
      haversineKm(newPickup, existingDropoff) + haversineKm(existingDropoff, newDropoff),
      haversineKm(newPickup, newDropoff) + haversineKm(newDropoff, existingDropoff),
    ) - Math.max(soloExisting, soloNew),
  );

  return {
    restaurantProximityKm,
    detourKm: Math.min(detourKm, pureDetourKm),
  };
}

export function moveTowards(from: LatLng, to: LatLng, stepKm: number): LatLng {
  const dist = haversineKm(from, to);
  if (dist <= stepKm || dist < 0.005) {
    return { lat: to.lat, lng: to.lng };
  }
  const ratio = stepKm / dist;
  return {
    lat: Number((from.lat + (to.lat - from.lat) * ratio).toFixed(6)),
    lng: Number((from.lng + (to.lng - from.lng) * ratio).toFixed(6)),
  };
}

export function bearingDegrees(from: LatLng, to: LatLng): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const toDeg = (r: number) => (r * 180) / Math.PI;
  const dLng = toRad(to.lng - from.lng);
  const lat1 = toRad(from.lat);
  const lat2 = toRad(to.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}
