import { useEffect, useRef } from 'react';
import maplibregl, { type GeoJSONSource, type Map as MapLibreMap } from 'maplibre-gl';
import type { OpsOffer, OpsOrder, OpsRestaurant, OpsRider, SurgeZone } from '../../types/api';

const DEFAULT_CENTER: [number, number] = [77.5946, 12.9716];
const OPENFREEMAP_DARK_STYLE = 'https://tiles.openfreemap.org/styles/dark';

function resolveMapStyle(): string | maplibregl.StyleSpecification {
  const vectorStyleUrl = (import.meta.env.VITE_CARTO_VECTOR_STYLE_URL as string | undefined)?.trim();
  if (vectorStyleUrl) {
    return vectorStyleUrl;
  }

  const rasterTileUrl = (import.meta.env.VITE_CARTO_RASTER_TILE_URL as string | undefined)?.trim();
  if (rasterTileUrl) {
    const tiles = rasterTileUrl.includes('{s}')
      ? ['a', 'b', 'c', 'd'].map((s) => rasterTileUrl.replace('{s}', s))
      : [rasterTileUrl];
    return {
      version: 8,
      sources: {
        'carto-dark': {
          type: 'raster',
          tiles,
          tileSize: 256,
          attribution: '&copy; OpenStreetMap &copy; CARTO',
        },
      },
      layers: [
        {
          id: 'carto-dark-tiles',
          type: 'raster',
          source: 'carto-dark',
          minzoom: 0,
          maxzoom: 20,
        },
      ],
    };
  }

  const cartoApiKey = (import.meta.env.VITE_CARTO_API_KEY as string | undefined)?.trim();
  if (cartoApiKey) {
    const encodedKey = encodeURIComponent(cartoApiKey);
    return {
      version: 8,
      sources: {
        'carto-dark': {
          type: 'raster',
          tiles: [
            `https://a.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}@2x.png?key=${encodedKey}`,
            `https://b.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}@2x.png?key=${encodedKey}`,
            `https://c.basemaps.cartocdn.com/rastertiles/dark_all/{z}/{x}/{y}@2x.png?key=${encodedKey}`,
          ],
          tileSize: 256,
          attribution: '&copy; OpenStreetMap &copy; CARTO',
        },
      },
      layers: [
        {
          id: 'carto-dark-tiles',
          type: 'raster',
          source: 'carto-dark',
          minzoom: 0,
          maxzoom: 20,
        },
      ],
    };
  }

  // Zero-API-key dark vector basemap fallback (no watermarks)
  return OPENFREEMAP_DARK_STYLE;
}

interface CityMapProps {
  riders: OpsRider[];
  restaurants: OpsRestaurant[];
  orders: OpsOrder[];
  offers: OpsOffer[];
  surgeZones?: SurgeZone[];
  showSurgeHeatmap?: boolean;
  selectedOrderId?: string | null;
  onSelectOrder?: (orderId: string) => void;
  onMapClick?: (lat: number, lng: number) => void;
  focusCoords?: { lat: number; lng: number } | null;
  zoom?: number;
  className?: string;
}

export function CityMap({
  riders,
  restaurants,
  orders,
  offers,
  surgeZones = [],
  showSurgeHeatmap = true,
  selectedOrderId = null,
  onSelectOrder,
  onMapClick,
  focusCoords = null,
  zoom = 12.8,
  className = 'w-full h-full',
}: CityMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const mapLoadedRef = useRef(false);
  const riderMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const restMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const dropoffMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const onMapClickRef = useRef(onMapClick);
  onMapClickRef.current = onMapClick;
  const onSelectOrderRef = useRef(onSelectOrder);
  onSelectOrderRef.current = onSelectOrder;
  const syncOverlaysRef = useRef<() => void>(() => {});

  // Initialize MapLibre once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new maplibregl.Map({
      container: containerRef.current,
      style: resolveMapStyle(),
      center: focusCoords ? [focusCoords.lng, focusCoords.lat] : DEFAULT_CENTER,
      zoom,
      attributionControl: { compact: true },
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');

    map.on('click', (e) => {
      if (onMapClickRef.current) {
        onMapClickRef.current(
          Number(e.lngLat.lat.toFixed(6)),
          Number(e.lngLat.lng.toFixed(6)),
        );
      }
    });

    map.on('load', () => {
      mapLoadedRef.current = true;

      // Surge Heatmap Source & Layer
      map.addSource('surge-zones', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addLayer({
        id: 'surge-heat',
        type: 'heatmap',
        source: 'surge-zones',
        paint: {
          'heatmap-weight': ['interpolate', ['linear'], ['get', 'intensity'], 0, 0, 1, 1],
          'heatmap-intensity': 1.2,
          'heatmap-color': [
            'interpolate',
            ['linear'],
            ['heatmap-density'],
            0, 'rgba(0,0,0,0)',
            0.25, 'rgba(245, 158, 11, 0.18)',
            0.55, 'rgba(255, 59, 92, 0.42)',
            0.9, 'rgba(255, 59, 92, 0.72)',
          ],
          'heatmap-radius': 65,
          'heatmap-opacity': 0.75,
        },
      });

      // Active delivery routes
      map.addSource('active-routes', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addLayer({
        id: 'routes-glow',
        type: 'line',
        source: 'active-routes',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['case', ['get', 'batched'], '#06B6D4', ['get', 'selected'], '#FF3B5C', '#10B981'],
          'line-width': ['case', ['get', 'selected'], 7, 5],
          'line-opacity': 0.22,
        },
      });

      map.addLayer({
        id: 'routes-line',
        type: 'line',
        source: 'active-routes',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': ['case', ['get', 'batched'], '#22d3ee', ['get', 'selected'], '#FF3B5C', '#34d399'],
          'line-width': ['case', ['get', 'selected'], 3, 2],
          'line-opacity': 0.85,
        },
      });

      // Pending offer dashed lines (restaurant -> offered rider)
      map.addSource('offer-lines', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });

      map.addLayer({
        id: 'offers-dashed',
        type: 'line',
        source: 'offer-lines',
        layout: { 'line-cap': 'round' },
        paint: {
          'line-color': '#F59E0B',
          'line-width': 2.2,
          'line-dasharray': [2, 2],
          'line-opacity': 0.9,
        },
      });

      syncOverlaysRef.current();
    });

    mapRef.current = map;

    return () => {
      riderMarkersRef.current.forEach((m) => m.remove());
      riderMarkersRef.current.clear();
      restMarkersRef.current.forEach((m) => m.remove());
      restMarkersRef.current.clear();
      dropoffMarkersRef.current.forEach((m) => m.remove());
      dropoffMarkersRef.current.clear();
      map.remove();
      mapRef.current = null;
      mapLoadedRef.current = false;
    };
  }, []);

  // Focus camera gently when focusCoords changes
  useEffect(() => {
    if (!mapRef.current || !focusCoords) return;
    mapRef.current.easeTo({
      center: [focusCoords.lng, focusCoords.lat],
      duration: 750,
    });
  }, [focusCoords?.lat, focusCoords?.lng]);

  // Update GeoJSON layers (surge, routes, offer vectors)
  const syncOverlays = () => {
    const map = mapRef.current;
    if (!map || !mapLoadedRef.current) return;

    const riderMap = new Map(riders.map((r) => [r.id, r]));
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    // Surge heatmap
    const surgeSrc = map.getSource('surge-zones') as GeoJSONSource | undefined;
    if (surgeSrc) {
      map.setLayoutProperty('surge-heat', 'visibility', showSurgeHeatmap ? 'visible' : 'none');
      surgeSrc.setData({
        type: 'FeatureCollection',
        features: surgeZones
          .filter((z) => z.multiplier > 1.05 || z.demand > 0)
          .map((z) => ({
            type: 'Feature',
            properties: {
              intensity: Math.min(1, (z.multiplier - 1) / 1.4 + z.demand * 0.05),
              multiplier: z.multiplier,
            },
            geometry: {
              type: 'Point',
              coordinates: [z.lng, z.lat],
            },
          })),
      });
    }

    // Active routes
    const routesSrc = map.getSource('active-routes') as GeoJSONSource | undefined;
    if (routesSrc) {
      const routeFeatures: GeoJSON.Feature[] = [];
      for (const o of orders) {
        if (!['READY', 'PICKED_UP', 'ACCEPTED'].includes(o.status)) continue;
        if (selectedOrderId && o.id !== selectedOrderId) continue;

        const r = o.assigned_rider_id ? riderMap.get(o.assigned_rider_id) : undefined;
        const coords: number[][] = [];
        if (r?.lat != null && r?.lng != null) {
          coords.push([r.lng, r.lat]);
        }
        if (o.status !== 'PICKED_UP') {
          coords.push([o.pickup_location.lng, o.pickup_location.lat]);
        }
        coords.push([o.dropoff_location.lng, o.dropoff_location.lat]);

        if (coords.length >= 2) {
          routeFeatures.push({
            type: 'Feature',
            properties: {
              order_id: o.id,
              batched: Boolean(o.batch_id),
              selected: o.id === selectedOrderId,
            },
            geometry: {
              type: 'LineString',
              coordinates: coords,
            },
          });
        }
      }
      routesSrc.setData({ type: 'FeatureCollection', features: routeFeatures });
    }

    // Offer dashed vectors
    const offersSrc = map.getSource('offer-lines') as GeoJSONSource | undefined;
    if (offersSrc) {
      const offerFeatures: GeoJSON.Feature[] = [];
      for (const ofr of offers) {
        const o = orderMap.get(ofr.order_id);
        const r = riderMap.get(ofr.rider_id);
        if (!o || !r || r.lat == null || r.lng == null) continue;
        if (selectedOrderId && o.id !== selectedOrderId) continue;
        offerFeatures.push({
          type: 'Feature',
          properties: { offer_id: ofr.offer_id },
          geometry: {
            type: 'LineString',
            coordinates: [
              [o.pickup_location.lng, o.pickup_location.lat],
              [r.lng, r.lat],
            ],
          },
        });
      }
      offersSrc.setData({ type: 'FeatureCollection', features: offerFeatures });
    }
  };

  syncOverlaysRef.current = syncOverlays;

  useEffect(() => {
    syncOverlays();
  }, [riders, orders, offers, surgeZones, showSurgeHeatmap, selectedOrderId]);

  // Update Restaurant Markers
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const seen = new Set<string>();
    for (const rest of restaurants) {
      seen.add(rest.id);
      if (restMarkersRef.current.has(rest.id)) {
        restMarkersRef.current.get(rest.id)!.setLngLat([rest.lng, rest.lat]);
        continue;
      }

      const el = document.createElement('div');
      el.className = 'group relative flex items-center justify-center cursor-pointer';
      el.innerHTML = `
        <div style="
          width: 22px; height: 22px; border-radius: 7px;
          background: rgba(245, 158, 11, 0.22);
          border: 1.5px solid #F59E0B;
          box-shadow: 0 0 12px rgba(245, 158, 11, 0.45);
          display: flex; align-items: center; justify-content: center;
          backdrop-filter: blur(4px);
        ">
          <div style="width: 6px; height: 6px; border-radius: 2px; background: #FBBF24;"></div>
        </div>
      `;

      const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(
        `<div style="font-size:11px;">
          <div style="font-weight:700;color:#fbbf24;margin-bottom:2px;">RESTAURANT</div>
          <div style="font-weight:600;color:#fff;">${rest.name}</div>
          <div style="font-family:JetBrains Mono,monospace;font-size:10px;color:#94a3b8;margin-top:2px;">${rest.lat.toFixed(4)}, ${rest.lng.toFixed(4)}</div>
        </div>`,
      );

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([rest.lng, rest.lat])
        .setPopup(popup)
        .addTo(map);
      restMarkersRef.current.set(rest.id, marker);
    }

    for (const [id, m] of restMarkersRef.current.entries()) {
      if (!seen.has(id)) {
        m.remove();
        restMarkersRef.current.delete(id);
      }
    }
  }, [restaurants]);

  // Update Customer Dropoff Beacons
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const visibleOrders = orders.filter(
      (o) =>
        ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'].includes(o.status) &&
        (!selectedOrderId || o.id === selectedOrderId),
    );
    const seen = new Set<string>();

    for (const o of visibleOrders) {
      seen.add(o.id);
      const existing = dropoffMarkersRef.current.get(o.id);
      if (existing) {
        existing.setLngLat([o.dropoff_location.lng, o.dropoff_location.lat]);
        continue;
      }

      const el = document.createElement('div');
      el.style.cursor = 'pointer';
      const isSelected = o.id === selectedOrderId;
      el.innerHTML = `
        <div style="position:relative;width:${isSelected ? 18 : 12}px;height:${isSelected ? 18 : 12}px;display:flex;align-items:center;justify-content:center;">
          <span style="
            position:absolute;inset:0;border-radius:9999px;
            background:#FF3B5C;opacity:0.4;
            animation: ping 2s cubic-bezier(0,0,0.2,1) infinite;
          "></span>
          <span style="
            width:${isSelected ? 10 : 7}px;height:${isSelected ? 10 : 7}px;border-radius:9999px;
            background:#FF3B5C;border:1.5px solid #fff;
            box-shadow:0 0 10px rgba(255,59,92,0.75);
          "></span>
        </div>
      `;
      el.addEventListener('click', (evt) => {
        evt.stopPropagation();
        onSelectOrderRef.current?.(o.id);
      });

      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([o.dropoff_location.lng, o.dropoff_location.lat])
        .addTo(map);
      dropoffMarkersRef.current.set(o.id, marker);
    }

    for (const [id, m] of dropoffMarkersRef.current.entries()) {
      if (!seen.has(id)) {
        m.remove();
        dropoffMarkersRef.current.delete(id);
      }
    }
  }, [orders, selectedOrderId]);

  // Update Live Moving Rider Markers with capacity pill (0/2, 1/2, 2/2) & cyan batch ring
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const batchedRiderIds = new Set(
      orders
        .filter((o) => o.batch_id && o.assigned_rider_id && ['READY', 'PICKED_UP'].includes(o.status))
        .map((o) => o.assigned_rider_id!),
    );

    const seen = new Set<string>();
    for (const r of riders) {
      if (r.lat == null || r.lng == null) continue;
      if (!r.is_online) continue;
      seen.add(r.id);

      const isBatched = batchedRiderIds.has(r.id);
      const isFull = r.active_load >= r.capacity;
      const borderColor = isBatched ? '#06B6D4' : isFull ? '#FF3B5C' : r.active_load > 0 ? '#10B981' : '#64748b';
      const bg = isBatched
        ? 'rgba(6, 182, 212, 0.25)'
        : isFull
          ? 'rgba(255, 59, 92, 0.25)'
          : r.active_load > 0
            ? 'rgba(16, 185, 129, 0.25)'
            : 'rgba(15, 23, 42, 0.88)';
      const badgeHtml = `
        <div style="
          position: relative;
          display: flex; align-items: center; gap: 3px;
          padding: 2px 6px;
          border-radius: 9999px;
          background: ${bg};
          border: 1.5px solid ${borderColor};
          box-shadow: 0 0 ${isBatched ? '14px rgba(6,182,212,0.75)' : '8px rgba(0,0,0,0.6)'};
          color: #f8fafc;
          font-family: 'JetBrains Mono', monospace;
          font-size: 9px;
          font-weight: 700;
          backdrop-filter: blur(6px);
          transition: transform 0.35s ease;
          white-space: nowrap;
        ">
          ${isBatched ? '<span style="position:absolute;inset:-4px;border-radius:9999px;border:1.5px solid rgba(34,211,238,0.65);animation:ping 1.8s infinite;"></span>' : ''}
          <span style="width:5px;height:5px;border-radius:9999px;background:${borderColor};"></span>
          <span>${r.active_load}/${r.capacity}</span>
        </div>
      `;

      const existing = riderMarkersRef.current.get(r.id);
      if (existing) {
        existing.setLngLat([r.lng, r.lat]);
        existing.getElement().innerHTML = badgeHtml;
      } else {
        const el = document.createElement('div');
        el.innerHTML = badgeHtml;
        el.style.cursor = 'pointer';

        const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(
          `<div style="font-size:11px;">
            <div style="font-weight:700;color:${borderColor};margin-bottom:2px;">${isBatched ? 'BATCHED RIDER' : 'LIVE RIDER'}</div>
            <div style="font-weight:600;color:#fff;">${r.name}</div>
            <div style="font-family:JetBrains Mono,monospace;font-size:10px;color:#cbd5e1;margin-top:2px;">
              Load: ${r.active_load}/${r.capacity} • ${Math.round(r.speed_kmh)} km/h
            </div>
          </div>`,
        );

        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([r.lng, r.lat])
          .setPopup(popup)
          .addTo(map);
        riderMarkersRef.current.set(r.id, marker);
      }
    }

    for (const [id, m] of riderMarkersRef.current.entries()) {
      if (!seen.has(id)) {
        m.remove();
        riderMarkersRef.current.delete(id);
      }
    }
  }, [riders, orders]);

  return <div ref={containerRef} className={className} />;
}
