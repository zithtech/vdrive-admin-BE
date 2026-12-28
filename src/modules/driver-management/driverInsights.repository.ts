import { query } from '../../shared/database';

/**
 * Read-only lookups for the driver profile page: rider ratings, the driver's own
 * support tickets, and SOS events (raised by the driver or on their trips).
 * Every query is keyed on the driver's UUID.
 */

export interface DriverReview {
  trip_id: string;
  trip_code: string | null;
  rating: number | null;
  feedback: string | null;
  rider_name: string | null;
  created_at: string;
}

export interface DriverRatings {
  average: number | null;
  rated_trips: number;
  distribution: Record<'1' | '2' | '3' | '4' | '5', number>;
  low_rated: number;
  reviews: DriverReview[];
  tickets: {
    id: string;
    subject: string | null;
    description: string | null;
    category: string | null;
    status: string | null;
    priority: string | null;
    created_at: string;
    resolved_at: string | null;
  }[];
}

export interface DriverSosEvent {
  id: string;
  status: string;
  raised_by: 'driver' | 'rider';
  trip_id: string | null;
  trip_code: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution_reason: string | null;
  resolution_notes: string | null;
}

const REVIEW_LIMIT = 25;
const TICKET_LIMIT = 20;
const SOS_LIMIT = 50;

let logsTableKnown: boolean | null = null;
async function hasSosLogs(): Promise<boolean> {
  if (logsTableKnown === null) {
    const r = await query(`SELECT to_regclass('public.sos_event_logs') IS NOT NULL AS ok`);
    logsTableKnown = !!r.rows[0]?.ok;
  }
  return logsTableKnown;
}

export const DriverInsightsRepository = {
  async getRatings(driverId: string): Promise<DriverRatings> {
    const [summary, reviews, tickets] = await Promise.all([
      query(
        `SELECT
           ROUND(AVG(driver_rating)::numeric, 2)::float AS average,
           COUNT(*)::int AS rated_trips,
           COUNT(*) FILTER (WHERE ROUND(driver_rating) = 1)::int AS r1,
           COUNT(*) FILTER (WHERE ROUND(driver_rating) = 2)::int AS r2,
           COUNT(*) FILTER (WHERE ROUND(driver_rating) = 3)::int AS r3,
           COUNT(*) FILTER (WHERE ROUND(driver_rating) = 4)::int AS r4,
           COUNT(*) FILTER (WHERE ROUND(driver_rating) = 5)::int AS r5
         FROM trips
         WHERE driver_id = $1 AND driver_rating IS NOT NULL AND driver_rating > 0`,
        [driverId]
      ),
      query(
        `SELECT t.trip_id, t.trip_code, t.driver_rating::float AS rating, t.driver_feedback AS feedback,
                COALESCE(
                  NULLIF(to_jsonb(u)->>'full_name', ''),
                  NULLIF(TRIM(CONCAT(to_jsonb(u)->>'first_name', ' ', to_jsonb(u)->>'last_name')), ''),
                  NULLIF(to_jsonb(u)->>'name', '')
                ) AS rider_name,
                COALESCE(t.ended_at, t.updated_at, t.created_at) AS created_at
           FROM trips t
           LEFT JOIN users u ON u.id = t.user_id
          WHERE t.driver_id = $1
            AND ((t.driver_rating IS NOT NULL AND t.driver_rating > 0) OR NULLIF(TRIM(t.driver_feedback), '') IS NOT NULL)
          ORDER BY COALESCE(t.ended_at, t.updated_at, t.created_at) DESC
          LIMIT ${REVIEW_LIMIT}`,
        [driverId]
      ),
      query(
        `SELECT id, subject, description, category, status, priority, created_at, resolved_at
           FROM support_tickets
          WHERE driver_id = $1
          ORDER BY created_at DESC
          LIMIT ${TICKET_LIMIT}`,
        [driverId]
      ),
    ]);

    const s = summary.rows[0] || {};
    const distribution = { '1': s.r1 || 0, '2': s.r2 || 0, '3': s.r3 || 0, '4': s.r4 || 0, '5': s.r5 || 0 };
    return {
      average: s.average ?? null,
      rated_trips: s.rated_trips || 0,
      distribution,
      low_rated: distribution['1'] + distribution['2'],
      reviews: reviews.rows,
      tickets: tickets.rows,
    };
  },

  async getSos(driverId: string): Promise<DriverSosEvent[]> {
    const withLogs = await hasSosLogs();
    const resolution = withLogs
      ? `LEFT JOIN LATERAL (
           SELECT l.note, l.meta FROM sos_event_logs l
            WHERE l.sos_id = s.id AND l.action IN ('RESOLVED', 'CANCELLED')
            ORDER BY l.created_at DESC LIMIT 1
         ) r ON true`
      : `LEFT JOIN LATERAL (SELECT NULL::text AS note, NULL::jsonb AS meta) r ON true`;
    const result = await query(
      `SELECT s.id, s.status, s.trip_id, t.trip_code, s.created_at, s.resolved_at,
              CASE WHEN s.user_id = $1 THEN 'driver' ELSE 'rider' END AS raised_by,
              -- The alert's own columns (sos_handling migration) when present, else the resolve log.
              COALESCE(NULLIF(to_jsonb(s)->>'reason', ''), r.meta->>'reason') AS resolution_reason,
              COALESCE(NULLIF(to_jsonb(s)->>'resolution_notes', ''), r.note) AS resolution_notes
         FROM sos_events s
         LEFT JOIN trips t ON t.trip_id = s.trip_id
         ${resolution}
        WHERE s.user_id = $1 OR t.driver_id = $1
        ORDER BY s.created_at DESC
        LIMIT ${SOS_LIMIT}`,
      [driverId]
    );
    return result.rows;
  },
};
