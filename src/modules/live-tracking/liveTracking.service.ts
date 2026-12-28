/**
 * Live driver tracking snapshot for the admin map.
 *
 * Sources of truth:
 *  - Who is online + latest GPS: Redis, written by the user API
 *    (`online_drivers` set, `driver_locations` GEO index, `driver_info:{id}` hash).
 *  - Ride status: Postgres active trips (authoritative), so the counts on page load
 *    always match the backend even if a live event was missed.
 *  - Profile (name, phone, vehicle, photo): Postgres `drivers`.
 *
 * Live changes after the snapshot arrive over Socket.IO in the `admin_live_map` room.
 */
import { getRedisClient } from '../../shared/redis';
import { query } from '../../shared/database';
import { transformDriverUrls } from '../driver-management/driverManagement.repository';

export type RideStatus = 'AVAILABLE' | 'ARRIVING_PICKUP' | 'ON_RIDE';
/** LIVE = recent fix; STALE = no update within the threshold; UNAVAILABLE = driver's GPS off; NO_LOCATION = never sent one. */
export type LocationStatus = 'LIVE' | 'STALE' | 'UNAVAILABLE' | 'NO_LOCATION';

/** Must match vDrive-User-Driver-API src/modules/drivers/driverRideState.ts. */
const PRE_PICKUP = ['ASSIGNED', 'ACCEPTED', 'ARRIVING', 'ARRIVED', 'VERIFICATION_PENDING'];
const ON_RIDE = ['LIVE', 'DESTINATION_REACHED', 'WAITING', 'DAY_HALT', 'RETURN_STARTED', 'RETURN_REACHED'];
const ACTIVE_TRIP_STATUSES = [...PRE_PICKUP, ...ON_RIDE];

export const STALE_THRESHOLD_MS = Number(process.env.LIVE_LOCATION_STALE_MS) || 60_000;

const rideStatusFor = (tripStatus?: string | null): RideStatus => {
  const s = String(tripStatus || '').toUpperCase();
  if (PRE_PICKUP.includes(s)) return 'ARRIVING_PICKUP';
  if (ON_RIDE.includes(s)) return 'ON_RIDE';
  return 'AVAILABLE';
};

export interface LiveDriver {
  driverId: string;
  t2dId: string | null;
  name: string;
  phone: string | null;
  photoUrl: string | null;
  /** The customer's car on the current trip (drivers don't own the vehicle). null when not on a trip. */
  vehicle: { number: string | null; model: string | null } | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  heading: number | null;
  speed: number | null;
  /** Device GPS fix time (ms). */
  fixTimestamp: number | null;
  /** Server time the latest location/heartbeat was received (ms). Drives staleness. */
  lastLocationUpdate: number | null;
  locationStatus: LocationStatus;
  gpsUnavailableReason: string | null;
  rideStatus: RideStatus;
  rideId: string | null;
  tripStatus: string | null;
}

export interface LiveSummary {
  totalOnline: number;
  /** Online, no active trip, and a live location: assignable for a new ride. */
  available: number;
  arrivingPickup: number;
  onRide: number;
  /** Stale or GPS unavailable or never located. */
  staleGps: number;
}

const toNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const locationStatusOf = (d: Pick<LiveDriver, 'lat' | 'lastLocationUpdate'>, gpsState: string | null, now: number): LocationStatus => {
  if (d.lat === null || d.lastLocationUpdate === null) return 'NO_LOCATION';
  if (gpsState === 'UNAVAILABLE') return 'UNAVAILABLE';
  return now - d.lastLocationUpdate > STALE_THRESHOLD_MS ? 'STALE' : 'LIVE';
};

export const summarize = (drivers: LiveDriver[]): LiveSummary => ({
  totalOnline: drivers.length,
  available: drivers.filter((d) => d.rideStatus === 'AVAILABLE' && d.locationStatus === 'LIVE').length,
  arrivingPickup: drivers.filter((d) => d.rideStatus === 'ARRIVING_PICKUP').length,
  onRide: drivers.filter((d) => d.rideStatus === 'ON_RIDE').length,
  staleGps: drivers.filter((d) => d.locationStatus !== 'LIVE').length,
});

/** Build live entries for the given online driver ids (all of them when omitted). */
const loadDrivers = async (onlyIds?: string[]): Promise<LiveDriver[]> => {
  const redis = getRedisClient();
  const online: string[] = await redis.smembers('online_drivers');
  const ids = onlyIds ? online.filter((id) => onlyIds.includes(id)) : online;
  if (ids.length === 0) return [];

  const pipe = redis.pipeline();
  ids.forEach((id) => pipe.hgetall(`driver_info:${id}`));
  pipe.geopos('driver_locations', ...ids);
  const results = (await pipe.exec()) || [];
  const infos = results.slice(0, ids.length).map((r) => (r?.[1] as Record<string, string>) || {});
  const geo = ((results[ids.length]?.[1] as ([string, string] | null)[]) || []) as ([string, string] | null)[];

  const [profilesRes, tripsRes] = await Promise.all([
    // Optional columns are read through to_jsonb(row) so a column that doesn't exist yields
    // NULL instead of failing the whole snapshot.
    query(
      `SELECT d.id::text AS id,
              to_jsonb(d)->>'t2d_id'          AS t2d_id,
              to_jsonb(d)->>'full_name'       AS full_name,
              to_jsonb(d)->>'first_name'      AS first_name,
              to_jsonb(d)->>'last_name'       AS last_name,
              to_jsonb(d)->>'phone_number'    AS phone_number,
              to_jsonb(d)->'profile_pic_url'  AS profile_pic_url,
              to_jsonb(d)->'address'->>'city' AS city
         FROM drivers d
        WHERE d.id::text = ANY($1::text[]) AND COALESCE((to_jsonb(d)->>'is_deleted')::boolean, false) = false`,
      [ids],
    ),
    // T2Drive drivers drive the customer's car: the vehicle lives on the trip.
    query(
      `SELECT DISTINCT ON (t.driver_id)
              t.driver_id::text AS driver_id, t.trip_id::text AS trip_id, t.trip_status::text AS trip_status,
              to_jsonb(t)->>'vehicle_number' AS vehicle_number,
              COALESCE(to_jsonb(t)->>'vehicle_model', to_jsonb(t)->>'vehicle_name') AS vehicle_model,
              to_jsonb(t)->>'vehicle_brand'  AS vehicle_brand
         FROM trips t
        WHERE t.trip_status::text = ANY($1::text[]) AND t.driver_id::text = ANY($2::text[])
        ORDER BY t.driver_id, t.updated_at DESC NULLS LAST`,
      [ACTIVE_TRIP_STATUSES, ids],
    ),
  ]);
  const profiles = new Map<string, any>(profilesRes.rows.map((r: any) => [r.id, r]));
  const trips = new Map<string, any>(tripsRes.rows.map((r: any) => [r.driver_id, r]));

  // Resolve each JSON/S3 profile photo to a signed URL before building the rows.
  await Promise.all(
    [...profiles.values()].map((p) => {
      // jsonb -> JS: a JSON-object photo arrives as an object, a plain URL as a string.
      if (p.profile_pic_url && typeof p.profile_pic_url === 'object') p.profile_pic_url = JSON.stringify(p.profile_pic_url);
      return transformDriverUrls(p);
    })
  );

  const now = Date.now();
  return ids.map((driverId, i) => {
    const info = infos[i];
    const p = profiles.get(driverId);
    const trip = trips.get(driverId);
    // Prefer the hash (written with each fix); fall back to the GEO index for older entries.
    const lat = toNum(info.lat) ?? toNum(geo[i]?.[1]);
    const lng = toNum(info.lng) ?? toNum(geo[i]?.[0]);
    const vehicleModel = [trip?.vehicle_brand, trip?.vehicle_model].filter(Boolean).join(' ') || null;
    const name = p?.full_name || [p?.first_name, p?.last_name].filter(Boolean).join(' ') || 'Unknown driver';

    const d: LiveDriver = {
      driverId,
      t2dId: p?.t2d_id ?? null,
      name,
      phone: p?.phone_number ?? null,
      photoUrl: p?.profile_pic_url ?? null,
      vehicle: trip?.vehicle_number || vehicleModel ? { number: trip?.vehicle_number ?? null, model: vehicleModel } : null,
      city: p?.city ?? null,
      lat,
      lng: lat === null ? null : lng,
      accuracy: toNum(info.accuracy),
      heading: toNum(info.heading),
      speed: toNum(info.speed),
      fixTimestamp: toNum(info.fix_at),
      lastLocationUpdate: toNum(info.last_updated),
      locationStatus: 'NO_LOCATION',
      gpsUnavailableReason: info.gps_state === 'UNAVAILABLE' ? info.gps_reason || 'UNKNOWN' : null,
      rideStatus: rideStatusFor(trip?.trip_status),
      rideId: trip?.trip_id ?? null,
      tripStatus: trip?.trip_status ?? null,
    };
    d.locationStatus = locationStatusOf(d, info.gps_state || null, now);
    return d;
  });
};

export const LiveTrackingService = {
  async getSnapshot() {
    const drivers = await loadDrivers();
    return {
      drivers,
      summary: summarize(drivers),
      staleThresholdMs: STALE_THRESHOLD_MS,
      serverTime: Date.now(),
    };
  },

  /** One online driver (e.g. a driver who just came online). null if not online. */
  async getDriver(driverId: string) {
    const [driver] = await loadDrivers([driverId]);
    return driver ?? null;
  },
};
