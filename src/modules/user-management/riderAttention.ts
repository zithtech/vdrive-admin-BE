/**
 * What may need an admin's attention about a rider, computed in SQL so the Riders list, its
 * "Needs attention" view, the tab and stat counts, the CSV export and the profile all use the
 * same rules.
 *
 * Each issue is { code, severity, value?, count?, date?, trip_id?, trip_code?, trip_status?, since? }.
 * "critical" and "warning" issues put a rider in Needs attention; "info" issues are shown on the
 * row and the profile only.
 *
 * The SQL expects `u` (users), `s` (the rider list's per-rider trip stats) and `w` (user_wallets)
 * to be in scope, as they are in riderList.repository's queries.
 */

export const RIDER_ISSUE_CODES = [
  'OPEN_SOS',
  'STUCK_TRIP',
  'PENALTY_OWED',
  'OPEN_TICKETS',
  'DELETION_REQUESTED',
  'HIGH_CANCEL_RATE',
  'LOW_RATING',
  'UNPAID_FARE',
  'NEGATIVE_WALLET',
] as const;
export type RiderIssueCode = (typeof RIDER_ISSUE_CODES)[number];
export type RiderIssueSeverity = 'critical' | 'warning' | 'info';

export interface RiderIssue {
  code: RiderIssueCode;
  severity: RiderIssueSeverity;
  /** Open alerts, open tickets, stuck or unpaid trips; the rating; the cancel share (0–1); the wallet balance. */
  value?: number;
  /** HIGH_CANCEL_RATE: cancellations in the window. */
  count?: number;
  /** DELETION_REQUESTED: the scheduled deletion day (YYYY-MM-DD, India time). */
  date?: string;
  /** STUCK_TRIP: the oldest stuck trip. */
  trip_id?: string;
  trip_code?: string;
  trip_status?: string;
  /** STUCK_TRIP: when that trip last changed. */
  since?: string;
}

/** Cancel rate is judged on recent bookings only, so old behaviour doesn't flag a rider for ever. */
export const CANCEL_WINDOW_DAYS = 30;
export const HIGH_CANCEL_MIN = 3;
export const HIGH_CANCEL_SHARE = 0.5;
export const LOW_RATING_THRESHOLD = 3.5;
export const LOW_RATING_MIN_RATINGS = 3;
export const STUCK_SEARCH_HOURS = 1;
export const STUCK_PRE_START_HOURS = 3;
export const STUCK_STARTED_HOURS = 24;

/** Trip statuses after a driver accepts and before the ride starts. */
export const TRIP_PRE_START = ['ACCEPTED', 'ASSIGNED', 'ARRIVING', 'ARRIVED', 'VERIFICATION_PENDING'] as const;
/** Trip statuses while the ride is under way. */
export const TRIP_STARTED = [
  'LIVE',
  'WAITING',
  'DAY_HALT',
  'DESTINATION_REACHED',
  'RETURN_STARTED',
  'RETURN_REACHED',
] as const;

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/**
 * A trip (alias `t`) that has stopped moving. A scheduled trip is measured from its start time,
 * so one booked for next week isn't stuck. Started trips get a day: outstation trips run long and
 * the trip row isn't touched by location updates.
 */
export const STUCK_TRIP = `(
  (t.trip_status::text = 'REQUESTED'
    AND GREATEST(t.updated_at, COALESCE(t.scheduled_start_time, t.created_at)) < NOW() - INTERVAL '${STUCK_SEARCH_HOURS} hours')
  OR (t.trip_status::text IN (${sqlList(TRIP_PRE_START)})
    AND GREATEST(t.updated_at, COALESCE(t.scheduled_start_time, t.created_at)) < NOW() - INTERVAL '${STUCK_PRE_START_HOURS} hours')
  OR (t.trip_status::text IN (${sqlList(TRIP_STARTED)})
    AND t.updated_at < NOW() - INTERVAL '${STUCK_STARTED_HOURS} hours')
)`;

const RIDER_CANCELLED = `t.trip_status::text IN ('CANCELLED', 'MID_CANCELLED') AND t.cancel_by::text = 'USER'`;
const IN_WINDOW = `t.created_at >= NOW() - INTERVAL '${CANCEL_WINDOW_DAYS} days'`;

/** Extra per-rider columns for the trip stats subquery (alias `t` over trips, grouped by rider). */
export const ATTENTION_TRIP_STATS = `
      COUNT(*) FILTER (WHERE ${IN_WINDOW})::int AS recent_bookings,
      COUNT(*) FILTER (WHERE ${IN_WINDOW} AND ${RIDER_CANCELLED})::int AS recent_rider_cancellations,
      COUNT(*) FILTER (
        WHERE t.trip_status::text = 'COMPLETED' AND COALESCE(t.payment_status::text, 'PENDING') IN ('PENDING', 'FAILED')
      )::int AS unpaid_trips,
      COUNT(*) FILTER (WHERE ${STUCK_TRIP})::int AS stuck_trips`;

const OPEN_SOS = `UPPER(COALESCE(sos.status, '')) NOT IN ('RESOLVED', 'CANCELLED')`;
/** Alerts the rider raised, plus alerts a driver raised on the rider's trips. */
const OPEN_SOS_COUNT = `(
  (SELECT COUNT(*) FROM sos_events sos WHERE sos.user_id = u.id AND ${OPEN_SOS})
  + (SELECT COUNT(*) FROM sos_events sos JOIN trips sost ON sost.trip_id = sos.trip_id
      WHERE sost.user_id = u.id AND sos.user_id IS DISTINCT FROM u.id AND ${OPEN_SOS})
)::int`;
const OPEN_TICKET_COUNT = `(SELECT COUNT(*) FROM user_support_tickets tk
  WHERE tk.user_id = u.id AND LOWER(COALESCE(tk.status, '')) NOT IN ('resolved', 'closed'))::int`;
const WALLET = 'COALESCE(w.balance, u.wallet_balance, 0)';
const issue = (code: RiderIssueCode, severity: RiderIssueSeverity, extra = '') =>
  `jsonb_build_object('code', '${code}', 'severity', '${severity}'${extra ? `, ${extra}` : ''})`;

/**
 * `CROSS JOIN LATERAL (...) ri` that adds `ri.issues` (jsonb array, worst first) for rider `u`.
 * Thresholds are constants, not user input, so they are inlined. Trip times are stored as UTC
 * without a zone; `since` is sent with one so browsers don't read it as local time.
 */
export const RIDER_ISSUES_LATERAL = `CROSS JOIN LATERAL (
  SELECT COALESCE(jsonb_agg(x.issue ORDER BY x.rank), '[]'::jsonb) AS issues
  FROM (
    SELECT 0 AS rank, ${issue('OPEN_SOS', 'critical', `'value', n.c`)} AS issue
      FROM (SELECT ${OPEN_SOS_COUNT} AS c) n WHERE n.c > 0
    UNION ALL
    SELECT 1, ${issue(
      'STUCK_TRIP',
      'critical',
      `'value', s.stuck_trips, 'trip_id', st.trip_id, 'trip_code', st.trip_code, 'trip_status', st.trip_status, 'since', st.since`
    )}
      FROM (
        SELECT t.trip_id, t.trip_code, t.trip_status::text AS trip_status,
               t.updated_at AT TIME ZONE 'UTC' AS since
          FROM trips t WHERE t.user_id = u.id AND ${STUCK_TRIP}
         ORDER BY t.created_at LIMIT 1
      ) st
     WHERE COALESCE(s.stuck_trips, 0) > 0
    UNION ALL
    SELECT 2, ${issue('PENALTY_OWED', 'warning')} WHERE COALESCE(u.has_unpaid_penalty, false)
    UNION ALL
    SELECT 3, ${issue('OPEN_TICKETS', 'warning', `'value', n.c`)}
      FROM (SELECT ${OPEN_TICKET_COUNT} AS c) n WHERE n.c > 0
    UNION ALL
    SELECT 4, ${issue('DELETION_REQUESTED', 'warning', `'date', (dr.scheduled_deletion_date AT TIME ZONE 'Asia/Kolkata')::date::text`)}
      FROM (
        SELECT dr.status::text AS status, dr.scheduled_deletion_date
          FROM deletion_requests dr WHERE dr.user_id = u.id
         ORDER BY dr.requested_at DESC NULLS LAST LIMIT 1
      ) dr
     WHERE UPPER(dr.status) = 'PENDING'
    UNION ALL
    SELECT 5, ${issue(
      'HIGH_CANCEL_RATE',
      'warning',
      `'value', ROUND(s.recent_rider_cancellations::numeric / s.recent_bookings, 2), 'count', s.recent_rider_cancellations`
    )}
     WHERE COALESCE(s.recent_rider_cancellations, 0) >= ${HIGH_CANCEL_MIN}
       AND s.recent_rider_cancellations >= ${HIGH_CANCEL_SHARE} * s.recent_bookings
    UNION ALL
    SELECT 6, ${issue('LOW_RATING', 'warning', `'value', s.rating`)}
     WHERE COALESCE(s.rated_trips, 0) >= ${LOW_RATING_MIN_RATINGS} AND s.rating < ${LOW_RATING_THRESHOLD}
    UNION ALL
    SELECT 7, ${issue('UNPAID_FARE', 'warning', `'value', s.unpaid_trips`)} WHERE COALESCE(s.unpaid_trips, 0) > 0
    UNION ALL
    SELECT 8, ${issue('NEGATIVE_WALLET', 'info', `'value', ${WALLET}`)} WHERE ${WALLET} < 0
  ) x
) ri`;

/** True when the rider has something an admin should act on (critical or warning). */
export const RIDER_NEEDS_ATTENTION = `jsonb_path_exists(ri.issues, '$[*] ? (@.severity != "info")')`;

/** Has at least one issue with one of the codes in the bound text[] parameter. */
export const RIDER_HAS_ISSUE = (param: string) =>
  `EXISTS (SELECT 1 FROM jsonb_array_elements(ri.issues) e WHERE e->>'code' = ANY(${param}::text[]))`;

/** COUNT ... FILTER columns, one per issue code: issue_OPEN_SOS, … */
export const RIDER_ISSUE_COUNT_COLUMNS = RIDER_ISSUE_CODES.map(
  (code) => `COUNT(*) FILTER (WHERE ri.issues @> '[{"code":"${code}"}]')::int AS "issue_${code}"`
).join(',\n           ');

export const riderIssueCountsFrom = (row: Record<string, unknown>) =>
  Object.fromEntries(RIDER_ISSUE_CODES.map((code) => [code, Number(row[`issue_${code}`] || 0)])) as Record<
    RiderIssueCode,
    number
  >;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One plain line per issue, for the CSV export. */
export function riderIssueText(i: RiderIssue): string {
  const n = Number(i.value || 0);
  switch (i.code) {
    case 'OPEN_SOS':
      return n > 1 ? `${n} open SOS alerts` : 'Open SOS alert';
    case 'STUCK_TRIP':
      return `Trip ${i.trip_code || ''} stuck in ${String(i.trip_status || '').toLowerCase().replace(/_/g, ' ')}`.replace(/\s+/g, ' ');
    case 'PENALTY_OWED':
      return 'Owes a penalty';
    case 'OPEN_TICKETS':
      return `${plural(n, 'open support ticket')}`;
    case 'DELETION_REQUESTED':
      return i.date ? `Asked to delete their account (due ${i.date})` : 'Asked to delete their account';
    case 'HIGH_CANCEL_RATE':
      return `Cancelled ${plural(Number(i.count || 0), 'booking')} in the last ${CANCEL_WINDOW_DAYS} days (${Math.round(n * 100)}% of bookings)`;
    case 'LOW_RATING':
      return `Low rating from drivers (${n.toFixed(1)})`;
    case 'UNPAID_FARE':
      return `${plural(n, 'completed trip')} not paid`;
    case 'NEGATIVE_WALLET':
      return 'Wallet balance is negative';
    default:
      return String(i.code);
  }
}
