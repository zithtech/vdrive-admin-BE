import config from '../../config';
import { logger } from '../../shared/logger';

export interface LatLng {
  lat: number;
  lng: number;
}

export type RouteSource = 'google_routes' | 'client' | 'straight_line' | 'distance_speed';

export interface RouteEstimate {
  distance_m: number;
  duration_s: number;
  source: RouteSource;
}

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const TIMEOUT_MS = 4000;
/** Same assumption the booking API already uses when the app sends no duration (30 km/h). */
const FALLBACK_METERS_PER_MIN = 500;
/** Roads are longer than the straight line between two points; 1.3 is a common urban detour factor. */
const ROAD_FACTOR = 1.3;

const haversineMeters = (a: LatLng, b: LatLng) => {
  const R = 6371000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

/** Google Routes API (computeRoutes), traffic-aware. Returns null if not configured or on any failure. */
async function googleRoute(from: LatLng, to: LatLng): Promise<RouteEstimate | null> {
  if (!config.googleMapsApiKey) return null;
  try {
    const res = await fetch(ROUTES_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.googleMapsApiKey,
        'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
      },
      body: JSON.stringify({
        origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
        destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
        travelMode: 'DRIVE',
        routingPreference: 'TRAFFIC_AWARE',
      }),
    });
    if (!res.ok) {
      logger.warn(`⚠️ Google Routes ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const body: any = await res.json();
    const route = body?.routes?.[0];
    const seconds = parseInt(String(route?.duration ?? '').replace(/s$/, ''), 10);
    if (!route || !Number.isFinite(seconds) || typeof route.distanceMeters !== 'number') return null;
    return { distance_m: route.distanceMeters, duration_s: seconds, source: 'google_routes' };
  } catch (err: any) {
    logger.warn(`⚠️ Google Routes failed: ${err.message}`);
    return null;
  }
}

export const RoutingService = {
  /**
   * Distance and duration for one leg, best source first:
   *  1. server-side Google route, 2. the app's own Directions result,
   *  3. straight-line distance × road factor (only coordinates known, e.g. driver → pickup),
   *  4. app distance at the average speed.
   */
  async estimate(opts: {
    from?: LatLng | null;
    to?: LatLng | null;
    client_distance_km?: number | null;
    client_duration_min?: number | null;
  }): Promise<RouteEstimate> {
    if (opts.from && opts.to) {
      const g = await googleRoute(opts.from, opts.to);
      if (g) return g;
    }
    const distance_m = Math.max(0, Math.round((opts.client_distance_km ?? 0) * 1000));
    if (opts.client_duration_min != null) {
      return { distance_m, duration_s: Math.max(0, Math.round(opts.client_duration_min * 60)), source: 'client' };
    }
    if (opts.from && opts.to && opts.client_distance_km == null) {
      const road = Math.round(haversineMeters(opts.from, opts.to) * ROAD_FACTOR);
      return { distance_m: road, duration_s: Math.round((road / FALLBACK_METERS_PER_MIN) * 60), source: 'straight_line' };
    }
    return { distance_m, duration_s: Math.round((distance_m / FALLBACK_METERS_PER_MIN) * 60), source: 'distance_speed' };
  },
};
