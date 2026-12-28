// src/modules/trip-management/tripList.rules.ts
/**
 * How the admin Trips page groups trips: status groups (the tabs), what "needs attention" means,
 * and how a trip's payment reads. Shared by the list, its counts, the CSV export and one trip, so
 * every number on the page comes from the same rules.
 *
 * Stuck-trip thresholds come from the rider rules (riderAttention.ts), so the Trips page and a
 * rider's profile agree on which trips are stuck.
 *
 * The SQL expects `t` (trips). Trip times are stored as UTC without a zone.
 */
import { STUCK_TRIP, TRIP_PRE_START, TRIP_STARTED } from '../user-management/riderAttention';

export { TRIP_PRE_START, TRIP_STARTED };

/** Every value of trip_status_enum. */
export const TRIP_STATUSES = [
  'REQUESTED',
  ...TRIP_PRE_START,
  ...TRIP_STARTED,
  'COMPLETED',
  'CANCELLED',
  'MID_CANCELLED',
] as const;

export const CLOSED_STATUSES = ['COMPLETED', 'CANCELLED', 'MID_CANCELLED'] as const;

/** The tabs. Status groups split every trip; "attention" and "upcoming" cut across them. */
export const TRIP_VIEWS = [
  'all',
  'attention',
  'finding_driver',
  'upcoming',
  'driver_on_way',
  'on_trip',
  'completed',
  'cancelled',
  'mid_cancelled',
] as const;
export type TripView = (typeof TRIP_VIEWS)[number];

export const TRIP_ISSUE_CODES = ['OPEN_SOS', 'STUCK', 'NO_DRIVER_SOON', 'UNPAID'] as const;
export type TripIssueCode = (typeof TRIP_ISSUE_CODES)[number];

export interface TripIssue {
  code: TripIssueCode;
  severity: 'critical' | 'warning';
  /** OPEN_SOS: open alerts on the trip. */
  value?: number;
}

/** A scheduled trip with no driver this close to its pickup time is flagged. */
export const NO_DRIVER_SOON_HOURS = 2;

export const PAYMENT_STATES = ['paid', 'due', 'pending', 'failed', 'refunded', 'none'] as const;
export type PaymentState = (typeof PAYMENT_STATES)[number];

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
const STATUS = 't.trip_status::text';

export const OPEN_SOS_COUNT = `(SELECT COUNT(*) FROM sos_events sos
  WHERE sos.trip_id = t.trip_id AND UPPER(COALESCE(sos.status, '')) NOT IN ('RESOLVED', 'CANCELLED'))::int`;

/** A scheduled trip nobody has taken that starts within the next few hours. */
export const NO_DRIVER_SOON = `(${STATUS} = 'REQUESTED' AND t.driver_id IS NULL AND t.booking_type::text = 'SCHEDULED'
  AND t.scheduled_start_time >= NOW() AND t.scheduled_start_time < NOW() + INTERVAL '${NO_DRIVER_SOON_HOURS} hours')`;

/** Finished, with nothing collected. */
export const UNPAID = `(${STATUS} = 'COMPLETED' AND COALESCE(t.payment_status::text, 'PENDING') IN ('PENDING', 'FAILED'))`;

export { STUCK_TRIP };

/** True when a trip has an issue: the "Needs attention" tab. */
export const NEEDS_ATTENTION = `(${STUCK_TRIP} OR ${NO_DRIVER_SOON} OR ${UNPAID} OR ${OPEN_SOS_COUNT} > 0)`;

/** `t.issues`-style jsonb array, worst first. */
export const TRIP_ISSUES = `(
  SELECT COALESCE(jsonb_agg(x.issue ORDER BY x.rank), '[]'::jsonb) FROM (
    SELECT 0 AS rank, jsonb_build_object('code', 'OPEN_SOS', 'severity', 'critical', 'value', n.c) AS issue
      FROM (SELECT ${OPEN_SOS_COUNT} AS c) n WHERE n.c > 0
    UNION ALL SELECT 1, jsonb_build_object('code', 'STUCK', 'severity', 'critical') WHERE ${STUCK_TRIP}
    UNION ALL SELECT 2, jsonb_build_object('code', 'NO_DRIVER_SOON', 'severity', 'warning') WHERE ${NO_DRIVER_SOON}
    UNION ALL SELECT 3, jsonb_build_object('code', 'UNPAID', 'severity', 'warning') WHERE ${UNPAID}
  ) x
)`;

/** SQL that is true when trip `t` has the given issue code. */
export const ISSUE_SQL: Record<TripIssueCode, string> = {
  OPEN_SOS: `${OPEN_SOS_COUNT} > 0`,
  STUCK: STUCK_TRIP,
  NO_DRIVER_SOON,
  UNPAID,
};

/**
 * What the payment means for this trip. A cancelled trip with nothing recorded has no payment
 * ("none"), not a pending one; a finished trip that is still pending is "due".
 */
export const PAYMENT_STATE = `CASE
  WHEN t.payment_status::text = 'PAID' THEN 'paid'
  WHEN t.payment_status::text = 'REFUNDED' THEN 'refunded'
  WHEN t.payment_status::text = 'FAILED' THEN 'failed'
  WHEN ${STATUS} = 'COMPLETED' THEN 'due'
  WHEN ${STATUS} IN ('CANCELLED', 'MID_CANCELLED') THEN 'none'
  ELSE 'pending'
END`;

/** SQL per view (tab). */
export const VIEW_SQL: Record<TripView, string> = {
  all: 'TRUE',
  attention: NEEDS_ATTENTION,
  finding_driver: `${STATUS} = 'REQUESTED'`,
  upcoming: `(t.booking_type::text = 'SCHEDULED' AND ${STATUS} NOT IN (${sqlList(CLOSED_STATUSES)})
    AND ${STATUS} NOT IN (${sqlList(TRIP_STARTED)}) AND t.scheduled_start_time >= NOW())`,
  driver_on_way: `${STATUS} IN (${sqlList(TRIP_PRE_START)})`,
  on_trip: `${STATUS} IN (${sqlList(TRIP_STARTED)})`,
  completed: `${STATUS} = 'COMPLETED'`,
  cancelled: `${STATUS} = 'CANCELLED'`,
  mid_cancelled: `${STATUS} = 'MID_CANCELLED'`,
};

/** What a trip costs: the locked final fare when there is one, else the quoted total. */
export const FARE = `COALESCE(NULLIF(t.final_total_fare_paise, 0) / 100.0, t.total_fare, 0)`;

/** The booking day in India, for date filters. */
export const BOOKED_DAY = `((t.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date`;
export const PICKUP_DAY = `((COALESCE(t.scheduled_start_time, t.created_at) AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date`;

const ISSUE_TEXT: Record<TripIssueCode, string> = {
  OPEN_SOS: 'Open SOS alert',
  STUCK: 'Stuck: no progress for too long',
  NO_DRIVER_SOON: `No driver, pickup within ${NO_DRIVER_SOON_HOURS} h`,
  UNPAID: 'Completed but not paid',
};
export const tripIssueText = (i: TripIssue) => ISSUE_TEXT[i.code] ?? i.code;
