// src/modules/trip-management/tripList.repository.ts
/**
 * Trips as the admin Trips page lists them: paged, filtered and sorted in SQL, with the tab counts
 * and the "now" numbers in the same round trip. One trip, with its history, for the drawer.
 *
 * Reads only. Changes to a trip still go through the booking API, which owns trip state.
 */
import { query } from '../../shared/database';
import { likePattern } from '../../shared/listQuery';
import { ACTION_LABELS } from '../activity-log/activity.catalog';
import {
  BOOKED_DAY,
  FARE,
  ISSUE_SQL,
  NEEDS_ATTENTION,
  PAYMENT_STATE,
  PICKUP_DAY,
  TRIP_ISSUE_CODES,
  TRIP_ISSUES,
  TRIP_VIEWS,
  VIEW_SQL,
  type PaymentState,
  type TripIssue,
  type TripIssueCode,
  type TripView,
} from './tripList.rules';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A trip code as riders and admins see it, e.g. T2Dtrip-0953. */
export const TRIP_CODE_RE = /^[A-Za-z0-9]{1,12}-\d{1,10}$/;

export const TRIP_EXPORT_MAX_ROWS = 10_000;

export interface TripQuery {
  page: number;
  limit: number;
  view: TripView;
  search?: string;
  /** YYYY-MM-DD, inclusive, India time. */
  from?: string;
  to?: string;
  /** Which day the range is on: when it was booked, or its pickup. */
  dateBy: 'booked' | 'pickup';
  rideTypes: string[];
  booking?: 'LIVE' | 'SCHEDULED';
  payments: PaymentState[];
  driver?: 'assigned' | 'unassigned';
  cancelBy: string[];
  /** Narrow the Needs attention tab to these issues. */
  issues: TripIssueCode[];
  sort: string;
  order: 'asc' | 'desc';
}

const NAME = (a: string) =>
  `COALESCE(NULLIF(TRIM(${a}.full_name), ''), NULLIF(CONCAT_WS(' ', ${a}.first_name, ${a}.last_name), ''))`;
const utc = (col: string) => `${col} AT TIME ZONE 'UTC'`;

/** Sort keys the client may ask for. Anything else is newest booking first. */
const SORTS: Record<string, string> = {
  booked: 't.created_at',
  pickup: 'COALESCE(t.scheduled_start_time, t.created_at)',
  updated: 't.updated_at',
  fare: FARE,
  status: 't.trip_status::text',
};

const JOINS = `
  LEFT JOIN users u ON u.id = t.user_id
  LEFT JOIN drivers d ON d.id = t.driver_id
  LEFT JOIN vehicles v ON v.id = t.vehicle_id`;

/**
 * Columns safe for the admin browser, under the names the Trips screen already reads. Never `t.*`:
 * the row holds the rider's start OTP. Times are sent with a zone so browsers read them right.
 */
const TRIP_COLUMNS = `
  t.trip_id,
  t.trip_code,
  t.user_id,
  ${NAME('u')} AS user_name,
  u.phone_number AS user_phone,
  u.user_code,
  t.driver_id,
  ${NAME('d')} AS driver_name,
  d.phone_number AS driver_phone,
  d.t2d_id AS driver_code,
  t.vehicle_id,
  COALESCE(v.vehicle_number, t.vehicle_number) AS car_number,
  COALESCE(v.model, t.vehicle_model) AS car_type,
  t.ride_type::text AS ride_type,
  t.service_type::text AS service_type,
  t.booking_type::text AS booking_type,
  t.trip_status::text AS trip_status,
  t.package_hours,
  t.outstation_trip_type,
  ${utc('t.original_scheduled_start_time')} AS original_scheduled_start_time,
  ${utc('t.scheduled_start_time')} AS scheduled_start_time,
  ${utc('t.actual_pickup_time')} AS actual_pickup_time,
  ${utc('t.actual_drop_time')} AS actual_drop_time,
  ${utc('t.assigned_at')} AS assigned_at,
  ${utc('t.started_at')} AS started_at,
  ${utc('t.ended_at')} AS ended_at,
  ${utc('t.created_at')} AS created_at,
  ${utc('t.updated_at')} AS updated_at,
  t.arrived_at,
  t.pickup_lat::float AS pickup_lat,
  t.pickup_lng::float AS pickup_lng,
  t.pickup_address,
  t.drop_lat::float AS drop_lat,
  t.drop_lng::float AS drop_lng,
  t.drop_address,
  t.distance_km::float AS distance_km,
  COALESCE(NULLIF(t.estimated_distance_m, 0) / 1000.0, t.distance_km)::float AS "Estimate_km",
  t.trip_duration_minutes,
  t.waiting_time_minutes,
  COALESCE(t.base_fare, 0)::float AS base_fare,
  COALESCE(t.waiting_charges, 0)::float AS waiting_charges,
  COALESCE(t.driver_allowance, 0)::float AS driver_allowance,
  COALESCE(t.platform_fee, 0)::float AS platform_fee,
  COALESCE(t.day_halt_charges, 0)::float AS day_halt_charges,
  COALESCE(t.additional_charges, 0)::float AS additional_charges,
  COALESCE(t.discount, 0)::float AS discount,
  t.coupon_code,
  COALESCE(t.total_fare, 0)::float AS total_fare,
  ${FARE}::float AS fare,
  COALESCE(t.paid_amount, 0)::float AS paid_amount,
  t.payment_status::text AS payment_status,
  ${PAYMENT_STATE} AS payment_state,
  t.cancel_reason::text AS cancel_reason,
  t.cancel_by::text AS cancel_by,
  t.notes,
  t.user_rating::float AS user_rating,
  t.driver_rating::float AS driver_rating,
  t.re_dispatch_count,
  t.pricing_model,
  t.pricing_version,
  t.estimated_pickup_fare_paise,
  t.estimated_ride_fare_paise,
  t.estimated_total_fare_paise,
  t.estimated_tax_paise,
  t.estimated_ride_seconds,
  t.actual_ride_seconds,
  t.day_halt_count,
  t.total_day_halt_paise,
  t.final_pickup_fare_paise,
  t.final_ride_fare_paise,
  t.final_day_halt_fare_paise,
  t.final_tax_paise,
  t.final_total_fare_paise,
  t.fare_finalized_at,
  ${TRIP_ISSUES} AS issues`;

function buildFilters(q: TripQuery) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (q.search) {
    const term = add(likePattern(q.search));
    where.push(`(
      t.trip_code ILIKE ${term} OR t.trip_id::text ILIKE ${term}
      OR ${NAME('u')} ILIKE ${term} OR u.phone_number ILIKE ${term} OR u.user_code ILIKE ${term}
      OR ${NAME('d')} ILIKE ${term} OR d.phone_number ILIKE ${term} OR d.t2d_id ILIKE ${term}
      OR t.pickup_address ILIKE ${term} OR t.drop_address ILIKE ${term}
      OR v.vehicle_number ILIKE ${term} OR t.vehicle_number ILIKE ${term}
    )`);
  }
  const day = q.dateBy === 'pickup' ? PICKUP_DAY : BOOKED_DAY;
  if (q.from) where.push(`${day} >= ${add(q.from)}::date`);
  if (q.to) where.push(`${day} <= ${add(q.to)}::date`);
  if (q.rideTypes.length) where.push(`t.ride_type::text = ANY(${add(q.rideTypes)}::text[])`);
  if (q.booking) where.push(`t.booking_type::text = ${add(q.booking)}`);
  if (q.payments.length) where.push(`(${PAYMENT_STATE}) = ANY(${add(q.payments)}::text[])`);
  if (q.driver === 'assigned') where.push('t.driver_id IS NOT NULL');
  if (q.driver === 'unassigned') where.push('t.driver_id IS NULL');
  if (q.cancelBy.length) where.push(`t.cancel_by::text = ANY(${add(q.cancelBy)}::text[])`);

  // The issue filter only narrows the attention tab, and is bound only when that tab is shown.
  const attentionView =
    q.view === 'attention' && q.issues.length
      ? `(${q.issues.map((c) => ISSUE_SQL[c]).join(' OR ')})`
      : VIEW_SQL.attention;

  return { where: where.length ? where.join('\n  AND ') : 'TRUE', params, attentionView };
}

function orderBy(q: TripQuery) {
  const sortSql = SORTS[q.sort] ?? SORTS.booked;
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${sortSql} ${dir} NULLS LAST, t.trip_id ${dir}`;
}

const viewSql = (q: TripQuery, attentionView: string) => (q.view === 'attention' ? attentionView : VIEW_SQL[q.view]);

export type TripRow = Record<string, unknown> & { trip_id: string; issues: TripIssue[] };
type Rows = Record<string, unknown>[];
export type TripDetail = TripRow & {
  trip_transactions: Rows;
  sos_events: Rows;
  /** What admins did to this trip, from the activity log, with their reasons. */
  admin_actions: Rows;
  /** Money after the ride: online payments, refunds and cancellation penalties. */
  payments: Rows;
  refunds: Rows;
  penalties: Rows;
  /** Calls the call desk logged against this trip code. */
  calls: Rows;
  /** How much GPS the driver's app sent during the trip; the points load separately. */
  route: { points: number; started_at: string | null; ended_at: string | null };
};

/** Most points a route replay sends; longer routes are thinned evenly, keeping both ends. */
export const ROUTE_MAX_POINTS = 2000;

/**
 * A side table the detail shows but does not need: one that is missing (an older database) or
 * failing reads as empty, so the trip itself still opens.
 */
async function optional(sql: string, params: unknown[]): Promise<Rows> {
  try {
    return (await query(sql, params)).rows;
  } catch {
    return [];
  }
}

const humanize = (code: string) => code.toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

export const TripListRepository = {
  /**
   * One page of trips, how many match each tab under the same filters, and the "now" numbers
   * (on a trip, finding a driver, needing attention), which ignore the filters: a trip stuck since
   * last month must show up even when the page is on today.
   */
  async findPage(q: TripQuery) {
    const { where, params, attentionView } = buildFilters(q);
    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;
    const countColumns = TRIP_VIEWS.map((v) => `COUNT(*) FILTER (WHERE ${VIEW_SQL[v]})::int AS "${v}"`).join(',\n  ');

    const [rows, counts, now] = await Promise.all([
      query(
        `SELECT ${TRIP_COLUMNS}
         FROM trips t ${JOINS}
         WHERE ${where} AND ${viewSql(q, attentionView)}
         ${orderBy(q)}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, q.limit, (q.page - 1) * q.limit]
      ),
      query(
        `SELECT ${countColumns},
           COUNT(*) FILTER (WHERE ${attentionView})::int AS attention_view,
           COALESCE(SUM(${FARE}) FILTER (WHERE ${VIEW_SQL.completed}), 0)::float AS completed_fare,
           COUNT(*) FILTER (WHERE ${VIEW_SQL.completed} AND (${PAYMENT_STATE}) = 'paid')::int AS completed_paid
         FROM trips t ${JOINS}
         WHERE ${where}`,
        params
      ),
      TripListRepository.nowCounts(),
    ]);

    const c0 = counts.rows[0] || {};
    const viewCounts = Object.fromEntries(TRIP_VIEWS.map((v) => [v, Number(c0[v] || 0)])) as Record<TripView, number>;
    return {
      trips: rows.rows as TripRow[],
      total: q.view === 'attention' ? Number(c0.attention_view || 0) : viewCounts[q.view],
      counts: viewCounts,
      totals: { completedFare: Number(c0.completed_fare || 0), completedPaid: Number(c0.completed_paid || 0) },
      now,
    };
  },

  /** Live numbers across every trip, whatever the page's filters. */
  async nowCounts() {
    const issueColumns = TRIP_ISSUE_CODES.map((c) => `COUNT(*) FILTER (WHERE ${ISSUE_SQL[c]})::int AS "${c}"`).join(',\n  ');
    const result = await query(
      `SELECT
         COUNT(*) FILTER (WHERE ${VIEW_SQL.finding_driver})::int AS finding_driver,
         COUNT(*) FILTER (WHERE ${VIEW_SQL.driver_on_way})::int AS driver_on_way,
         COUNT(*) FILTER (WHERE ${VIEW_SQL.on_trip})::int AS on_trip,
         COUNT(*) FILTER (WHERE ${VIEW_SQL.upcoming})::int AS upcoming,
         COUNT(*) FILTER (WHERE ${NEEDS_ATTENTION})::int AS attention,
         ${issueColumns}
       FROM trips t`
    );
    const r = result.rows[0] || {};
    return {
      findingDriver: Number(r.finding_driver || 0),
      driverOnWay: Number(r.driver_on_way || 0),
      onTrip: Number(r.on_trip || 0),
      upcoming: Number(r.upcoming || 0),
      attention: Number(r.attention || 0),
      issues: Object.fromEntries(TRIP_ISSUE_CODES.map((c) => [c, Number(r[c] || 0)])) as Record<TripIssueCode, number>,
    };
  },

  /** Every trip matching the query (no paging) for a CSV file. */
  async findForExport(q: TripQuery): Promise<{ rows: TripRow[]; truncated: boolean }> {
    const { where, params, attentionView } = buildFilters(q);
    const result = await query(
      `SELECT ${TRIP_COLUMNS}
       FROM trips t ${JOINS}
       WHERE ${where} AND ${viewSql(q, attentionView)}
       ${orderBy(q)}
       LIMIT $${params.length + 1}`,
      [...params, TRIP_EXPORT_MAX_ROWS + 1]
    );
    const rows = result.rows as TripRow[];
    return { rows: rows.slice(0, TRIP_EXPORT_MAX_ROWS), truncated: rows.length > TRIP_EXPORT_MAX_ROWS };
  },

  /**
   * One trip by UUID or trip code, with its history (oldest first) and safety alerts.
   * Null when unknown or malformed.
   */
  async findOne(id: string): Promise<TripDetail | null> {
    const byId = UUID_RE.test(id);
    if (!byId && !TRIP_CODE_RE.test(id)) return null;
    const result = await query(
      `SELECT ${TRIP_COLUMNS}
       FROM trips t ${JOINS}
       WHERE ${byId ? 't.trip_id = $1' : 'UPPER(t.trip_code) = UPPER($1)'}
       LIMIT 1`,
      [id]
    );
    const trip = result.rows[0] as TripRow | undefined;
    if (!trip) return null;

    const keys = [trip.trip_id, trip.trip_code].filter(Boolean) as string[];
    const [transactions, sos, adminActions, payments, refunds, penalties, calls, route] = await Promise.all([
      query(
        `SELECT id, trip_id, sequence_no, event_type::text AS event_type, status::text AS status,
                actor_type::text AS actor_type, actor_id, actor_name, changed_fields, old_value, new_value,
                notes, metadata, failure_reason, event_at
           FROM trip_transactions WHERE trip_id = $1
          ORDER BY sequence_no ASC`,
        [trip.trip_id]
      ),
      query(
        `SELECT id, user_id, user_type, status, created_at AT TIME ZONE 'UTC' AS created_at,
                resolved_at AT TIME ZONE 'UTC' AS resolved_at
           FROM sos_events WHERE trip_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [trip.trip_id]
      ),
      optional(
        `SELECT id, action, summary, reason, admin_name, created_at
           FROM admin_audit_logs
          WHERE entity_type = 'trip' AND entity_id = ANY($1::text[])
          ORDER BY created_at DESC LIMIT 100`,
        [keys]
      ),
      optional(
        `SELECT id, payment_type, amount, status, razorpay_payment_id, created_at AT TIME ZONE 'UTC' AS created_at
           FROM payments WHERE trip_id = $1::text ORDER BY created_at DESC LIMIT 20`,
        [trip.trip_id]
      ),
      optional(
        `SELECT id, party_type, paid_paise, charge_paise, refund_paise, reason, status, failure_reason, created_at, approved_at
           FROM refunds WHERE trip_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [trip.trip_id]
      ),
      optional(
        `SELECT id, party_type, amount_paise, outstanding_paise, status, reason, review_note,
                compensation_paise, compensation_status, created_at
           FROM penalties WHERE trip_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [trip.trip_id]
      ),
      optional(
        `SELECT c.id, c.direction, c.party_type, c.caller_name, c.phone_number, c.reason, c.outcome,
                c.duration_seconds, c.notes, c.started_at, h.name AS handled_by_name
           FROM support_calls c LEFT JOIN admin_users h ON h.id = c.handled_by
          WHERE UPPER(c.trip_code) = UPPER($1)
          ORDER BY c.started_at DESC LIMIT 20`,
        [trip.trip_code ?? '']
      ),
      optional(
        `SELECT COUNT(*)::int AS points, MIN(recorded_at) AS started_at, MAX(recorded_at) AS ended_at
           FROM driver_location_history WHERE trip_id = $1::text`,
        [trip.trip_id]
      ),
    ]);
    return {
      ...trip,
      trip_transactions: transactions.rows,
      sos_events: sos.rows,
      admin_actions: adminActions.map((a) => {
        const action = String(a.action);
        const summary = String(a.summary ?? '');
        const cut = summary.indexOf(' · ');
        return { ...a, label: ACTION_LABELS[action] ?? humanize(action), detail: cut >= 0 ? summary.slice(cut + 3) : null };
      }),
      payments,
      refunds,
      penalties,
      calls,
      route: {
        points: Number(route[0]?.points ?? 0),
        started_at: (route[0]?.started_at as string | null) ?? null,
        ended_at: (route[0]?.ended_at as string | null) ?? null,
      },
    };
  },

  /**
   * The GPS the driver's app sent during one trip, oldest first, for a route replay. Long routes
   * are thinned to ROUTE_MAX_POINTS, always keeping the first and last point.
   */
  async findRoute(id: string) {
    const byId = UUID_RE.test(id);
    if (!byId && !TRIP_CODE_RE.test(id)) return null;
    const found = await query(`SELECT trip_id FROM trips WHERE ${byId ? 'trip_id = $1' : 'UPPER(trip_code) = UPPER($1)'} LIMIT 1`, [id]);
    const tripId = found.rows[0]?.trip_id as string | undefined;
    if (!tripId) return null;
    const result = await query(
      `WITH p AS (
         SELECT latitude, longitude, speed, heading, recorded_at,
                ROW_NUMBER() OVER (ORDER BY recorded_at) AS n, COUNT(*) OVER () AS total
           FROM driver_location_history
          WHERE trip_id = $1::text AND latitude IS NOT NULL AND longitude IS NOT NULL
       )
       SELECT latitude::float AS lat, longitude::float AS lng, speed::float AS speed, heading::float AS heading, recorded_at
         FROM p
        WHERE total <= $2 OR n = 1 OR n = total OR (n - 1) % CEIL(total::numeric / $2)::int = 0
        ORDER BY recorded_at`,
      [tripId, ROUTE_MAX_POINTS]
    );
    return { trip_id: tripId, points: result.rows as { lat: number; lng: number; speed: number | null; heading: number | null; recorded_at: string }[] };
  },
};
