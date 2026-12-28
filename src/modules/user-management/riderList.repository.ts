import { query } from '../../shared/database';
import { likePattern } from '../../shared/listQuery';
import {
  ATTENTION_TRIP_STATS,
  RIDER_HAS_ISSUE,
  RIDER_ISSUE_COUNT_COLUMNS,
  RIDER_ISSUES_LATERAL,
  RIDER_NEEDS_ATTENTION,
  riderIssueCountsFrom,
  TRIP_PRE_START,
  TRIP_STARTED,
  type RiderIssue,
} from './riderAttention';

/**
 * Riders, as the Riders page lists them. Same set as the user API's own list: deleted accounts
 * are left out (they live on only for trip and payment history).
 */
export const RIDER_CONDITION = `u.is_deleted = false AND u.status::text <> 'deleted'`;

export const RIDER_STATUSES = ['active', 'inactive', 'suspended', 'blocked', 'pending_verification'] as const;
export const RIDER_VIEWS = ['all', 'active', 'on_trip', 'inactive', 'restricted', 'attention'] as const;
export type RiderView = (typeof RIDER_VIEWS)[number];

/**
 * new: no completed trip yet. recent: a completed trip in the last 30 days.
 * lapsed: rode before, but not in the last 90 days.
 */
export const RIDER_ACTIVITIES = ['new', 'recent', 'lapsed'] as const;
export type RiderActivity = (typeof RIDER_ACTIVITIES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A rider code: T2DU-00895 now, VDU-00895 before (a letter, then letters or digits, then the number). */
const RIDER_CODE_RE = /^[A-Za-z][A-Za-z0-9]{1,5}-?\d{1,10}$/;

/** Rows a single CSV export may hold. */
export const RIDER_EXPORT_MAX_ROWS = 10_000;

/** Trip statuses between a driver accepting and the trip ending: the rider is on a trip. */
export const TRIP_IN_PROGRESS = [...TRIP_PRE_START, ...TRIP_STARTED] as const;

const IN_PROGRESS_SQL = TRIP_IN_PROGRESS.map((s) => `'${s}'`).join(', ');

/**
 * Per-rider trip numbers, from the trips themselves (users.total_trips drifts from them).
 * Cancellations count only those the rider made; "no driver found" (SYSTEM) is not on them.
 * What a completed trip cost: the finalised fare when there is one, else what was paid, else the quote.
 * Zero counts as missing: paid_amount defaults to 0 on trips paid outside the app, and a 0 rating
 * is "not rated".
 */
const TRIP_STATS = `
  LEFT JOIN (
    SELECT
      t.user_id,
      COUNT(*)::int AS booked_trips,
      COUNT(*) FILTER (WHERE t.trip_status::text = 'COMPLETED')::int AS completed_trips,
      COUNT(*) FILTER (
        WHERE t.trip_status::text IN ('CANCELLED', 'MID_CANCELLED') AND t.cancel_by::text = 'USER'
      )::int AS rider_cancellations,
      COALESCE(SUM(
        COALESCE(NULLIF(t.final_total_fare_paise, 0) / 100.0, NULLIF(t.paid_amount, 0), t.total_fare)
      ) FILTER (WHERE t.trip_status::text = 'COMPLETED'), 0) AS total_spent,
      MAX(COALESCE(t.actual_drop_time, t.ended_at, t.updated_at))
        FILTER (WHERE t.trip_status::text = 'COMPLETED') AS last_ride_at,
      MAX(t.created_at) AS last_booking_at,
      ROUND(AVG(NULLIF(t.user_rating, 0)), 2) AS rating,
      COUNT(NULLIF(t.user_rating, 0))::int AS rated_trips,
      BOOL_OR(t.trip_status::text IN (${IN_PROGRESS_SQL})) AS on_trip,${ATTENTION_TRIP_STATS}
    FROM trips t
    WHERE t.user_id IS NOT NULL
    GROUP BY t.user_id
  ) s ON s.user_id = u.id
  LEFT JOIN user_wallets w ON w.user_id = u.id`;

/**
 * The rider's newest trip in progress, for the "On a trip" link. Only joined where rows are
 * listed (a page, or one rider), never in the counts.
 */
const CURRENT_TRIP = `
  LEFT JOIN LATERAL (
    SELECT
      t.trip_id,
      t.trip_code,
      t.trip_status::text AS trip_status,
      COALESCE(NULLIF(TRIM(d.full_name), ''), NULLIF(CONCAT_WS(' ', d.first_name, d.last_name), '')) AS driver_name
    FROM trips t
    LEFT JOIN drivers d ON d.id = t.driver_id
    WHERE t.user_id = u.id AND t.trip_status::text IN (${IN_PROGRESS_SQL})
    ORDER BY t.created_at DESC
    LIMIT 1
  ) ct ON TRUE`;

const COMPLETED = 'COALESCE(s.completed_trips, 0)';
const BOOKED = 'COALESCE(s.booked_trips, 0)';
const CANCELS = 'COALESCE(s.rider_cancellations, 0)';
/** Share of bookings the rider cancelled, 0–1; null before their first booking. */
const CANCEL_RATE = `(${CANCELS}::numeric / NULLIF(${BOOKED}, 0))`;
const WALLET = 'COALESCE(w.balance, u.wallet_balance, 0)';
const NAME = `COALESCE(NULLIF(TRIM(u.full_name), ''), NULLIF(CONCAT_WS(' ', u.first_name, u.last_name), ''))`;
const ON_TRIP = 'COALESCE(s.on_trip, false)';

/** Sort keys the client may ask for, mapped to SQL. Anything else falls back to newest first. */
const SORTS: Record<string, string> = {
  name: `LOWER(${NAME})`,
  status: 'u.status::text',
  trips: COMPLETED,
  spent: 'COALESCE(s.total_spent, 0)',
  cancel_rate: CANCEL_RATE,
  rating: 's.rating',
  wallet: WALLET,
  last_ride: 's.last_ride_at',
  last_booking: 's.last_booking_at',
  joined: 'u.created_at',
};

/**
 * Columns safe to send to the admin browser. Never `u.*`: the row holds the password hash,
 * OTP, wallet PIN hash, reset token and FCM token.
 */
const RIDER_COLUMNS = `
  u.id,
  u.user_code,
  ${NAME} AS full_name,
  u.first_name,
  u.last_name,
  u.phone_number,
  u.alternate_contact,
  u.email,
  u.status::text AS status,
  u.notes AS status_note,
  u.gender::text AS gender,
  u.date_of_birth::text AS date_of_birth,
  u.language,
  u.profile_url,
  u.emergency_contacts,
  u.phone_verified,
  u.onboarding_status::text AS onboarding_status,
  u.has_unpaid_penalty,
  u.referral_code,
  u.referral_count,
  u.created_at,
  u.updated_at,
  ${BOOKED} AS booked_trips,
  ${COMPLETED} AS completed_trips,
  ${CANCELS} AS rider_cancellations,
  ROUND(${CANCEL_RATE}, 4)::float AS cancel_rate,
  COALESCE(s.total_spent, 0)::float AS total_spent,
  s.last_ride_at,
  s.last_booking_at,
  s.rating::float AS rating,
  COALESCE(s.rated_trips, 0) AS rated_trips,
  ${WALLET}::float AS wallet_balance,
  ${ON_TRIP} AS on_trip,
  ct.trip_id AS current_trip_id,
  ct.trip_code AS current_trip_code,
  ct.trip_status AS current_trip_status,
  ct.driver_name AS current_trip_driver,
  ri.issues`;

export interface RiderQuery {
  page: number;
  limit: number;
  view: RiderView;
  search?: string;
  statuses: string[];
  activity?: RiderActivity;
  ratingMin?: number;
  ratingMax?: number;
  /** YYYY-MM-DD, inclusive, in India time. */
  joinedFrom?: string;
  joinedTo?: string;
  sort: string;
  order: 'asc' | 'desc';
  /** Issue codes; narrow the Needs attention view. */
  issues: string[];
}

export interface RiderRow {
  id: string;
  user_code: string | null;
  full_name: string | null;
  status: string;
  /** Kept for screens that still read the old field name. */
  total_trips: number;
  issues: RiderIssue[];
  [key: string]: unknown;
}

export interface RiderExportRow {
  user_code: string | null;
  name: string | null;
  phone_number: string | null;
  email: string | null;
  status: string;
  status_note: string | null;
  on_trip: boolean;
  completed_trips: number;
  booked_trips: number;
  rider_cancellations: number;
  cancel_rate: number | null;
  rating: number | null;
  total_spent: number;
  wallet_balance: number;
  last_ride_at: string | null;
  joined_at: string;
  issues: RiderIssue[];
}

/** WHERE for every filter except the view tab, and the SQL for each view. */
function buildFilters(q: RiderQuery) {
  const where: string[] = [RIDER_CONDITION];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (q.search) {
    const term = add(likePattern(q.search));
    where.push(`(
      u.full_name ILIKE ${term} OR u.first_name ILIKE ${term} OR u.last_name ILIKE ${term}
      OR CONCAT_WS(' ', u.first_name, u.last_name) ILIKE ${term}
      OR u.phone_number ILIKE ${term} OR u.email ILIKE ${term}
      OR u.user_code ILIKE ${term} OR u.id::text ILIKE ${term}
    )`);
  }
  if (q.statuses.length) where.push(`u.status::text = ANY(${add(q.statuses)}::text[])`);
  if (q.activity === 'new') where.push(`${COMPLETED} = 0`);
  if (q.activity === 'recent') where.push(`s.last_ride_at >= NOW() - INTERVAL '30 days'`);
  if (q.activity === 'lapsed') where.push(`s.last_ride_at < NOW() - INTERVAL '90 days'`);
  // Unrated riders have no rating to compare, so a rating filter leaves them out.
  if (q.ratingMin !== undefined) where.push(`s.rating >= ${add(q.ratingMin)}`);
  if (q.ratingMax !== undefined) where.push(`s.rating <= ${add(q.ratingMax)}`);
  if (q.joinedFrom) where.push(`(u.created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${add(q.joinedFrom)}::date`);
  if (q.joinedTo) where.push(`(u.created_at AT TIME ZONE 'Asia/Kolkata')::date <= ${add(q.joinedTo)}::date`);

  const views: Record<RiderView, string> = {
    all: 'TRUE',
    active: `u.status::text = 'active'`,
    on_trip: ON_TRIP,
    inactive: `u.status::text = 'inactive'`,
    restricted: `u.status::text IN ('suspended', 'blocked')`,
    // The issue filter is bound only when this view is shown, so every bound parameter is used.
    attention:
      q.view === 'attention' && q.issues.length
        ? `(${RIDER_NEEDS_ATTENTION} AND ${RIDER_HAS_ISSUE(add(q.issues))})`
        : RIDER_NEEDS_ATTENTION,
  };

  return { where: where.join('\n  AND '), params, views };
}

function orderBy(q: RiderQuery) {
  const sortSql = SORTS[q.sort] ?? SORTS.joined;
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${sortSql} ${dir} NULLS LAST, u.id ${dir}`;
}

const mapRow = (r: Record<string, unknown>): RiderRow =>
  ({ ...r, total_trips: r.completed_trips as number, issues: (r.issues as RiderIssue[]) ?? [] }) as RiderRow;

export const RiderListRepository = {
  /** One page of riders plus how many match each view tab under the same filters. */
  async findPage(q: RiderQuery) {
    const { where, params, views } = buildFilters(q);
    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    const [rows, counts] = await Promise.all([
      query(
        `SELECT ${RIDER_COLUMNS}
         FROM users u
         ${TRIP_STATS}
         ${CURRENT_TRIP}
         ${RIDER_ISSUES_LATERAL}
         WHERE ${where} AND ${views[q.view]}
         ${orderBy(q)}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, q.limit, (q.page - 1) * q.limit]
      ),
      query(
        `SELECT
           COUNT(*)::int AS "all",
           COUNT(*) FILTER (WHERE ${views.active})::int AS active,
           COUNT(*) FILTER (WHERE ${views.on_trip})::int AS on_trip,
           COUNT(*) FILTER (WHERE ${views.inactive})::int AS inactive,
           COUNT(*) FILTER (WHERE ${views.restricted})::int AS restricted,
           COUNT(*) FILTER (WHERE ${RIDER_NEEDS_ATTENTION})::int AS attention,
           COUNT(*) FILTER (WHERE ${views.attention})::int AS attention_view,
           ${RIDER_ISSUE_COUNT_COLUMNS}
         FROM users u
         ${TRIP_STATS}
         ${RIDER_ISSUES_LATERAL}
         WHERE ${where}`,
        params
      ),
    ]);

    const c0 = counts.rows[0] || {};
    const viewCounts = Object.fromEntries(RIDER_VIEWS.map((v) => [v, Number(c0[v] || 0)])) as Record<RiderView, number>;
    return {
      riders: rows.rows.map(mapRow),
      // With an issue filter the list is narrower than the Needs attention tab's own count.
      total: q.view === 'attention' ? Number(c0.attention_view || 0) : viewCounts[q.view],
      counts: viewCounts,
      /** Riders with each issue code, under the same filters. */
      issueCounts: riderIssueCountsFrom(c0),
    };
  },

  /** Every rider matching the query (no paging), with flat columns for a CSV file. */
  async findForExport(q: RiderQuery): Promise<{ rows: RiderExportRow[]; truncated: boolean }> {
    const { where, params, views } = buildFilters(q);
    const limitParam = `$${params.length + 1}`;
    const result = await query(
      `SELECT
         u.user_code,
         ${NAME} AS name,
         u.phone_number,
         u.email,
         u.status::text AS status,
         u.notes AS status_note,
         ${ON_TRIP} AS on_trip,
         ${COMPLETED} AS completed_trips,
         ${BOOKED} AS booked_trips,
         ${CANCELS} AS rider_cancellations,
         ROUND(${CANCEL_RATE}, 4)::float AS cancel_rate,
         s.rating::float AS rating,
         COALESCE(s.total_spent, 0)::float AS total_spent,
         ${WALLET}::float AS wallet_balance,
         s.last_ride_at::text AS last_ride_at,
         u.created_at::text AS joined_at,
         ri.issues
       FROM users u
       ${TRIP_STATS}
       ${RIDER_ISSUES_LATERAL}
       WHERE ${where} AND ${views[q.view]}
       ${orderBy(q)}
       LIMIT ${limitParam}`,
      [...params, RIDER_EXPORT_MAX_ROWS + 1]
    );
    const rows = result.rows as RiderExportRow[];
    return { rows: rows.slice(0, RIDER_EXPORT_MAX_ROWS), truncated: rows.length > RIDER_EXPORT_MAX_ROWS };
  },

  /**
   * One rider with the list's columns, by UUID or by rider code (T2DU-…, for links that show the
   * code). Null when unknown, malformed or deleted.
   */
  async findOne(id: string): Promise<RiderRow | null> {
    const byId = UUID_RE.test(id);
    if (!byId && !RIDER_CODE_RE.test(id)) return null;
    const result = await query(
      `SELECT ${RIDER_COLUMNS}
       FROM users u
       ${TRIP_STATS}
       ${CURRENT_TRIP}
       ${RIDER_ISSUES_LATERAL}
       WHERE ${RIDER_CONDITION} AND ${byId ? 'u.id = $1' : 'UPPER(u.user_code) = UPPER($1)'}`,
      [id]
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  },

  /** Whole-base numbers for the stat cards. */
  async getStats() {
    const result = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE u.status::text = 'active')::int AS active,
         COUNT(*) FILTER (WHERE ${ON_TRIP})::int AS on_trip,
         COUNT(*) FILTER (WHERE u.status::text IN ('suspended', 'blocked'))::int AS restricted,
         COUNT(*) FILTER (WHERE u.created_at >= NOW() - INTERVAL '30 days')::int AS new_last_30_days,
         COUNT(*) FILTER (WHERE s.last_ride_at >= NOW() - INTERVAL '30 days')::int AS rode_last_30_days,
         COUNT(*) FILTER (WHERE ${RIDER_NEEDS_ATTENTION})::int AS attention
       FROM users u
       ${TRIP_STATS}
       ${RIDER_ISSUES_LATERAL}
       WHERE ${RIDER_CONDITION}`
    );
    const t = result.rows[0];
    return {
      total: t.total,
      active: t.active,
      onTrip: t.on_trip,
      restricted: t.restricted,
      newLast30Days: t.new_last_30_days,
      rodeLast30Days: t.rode_last_30_days,
      attention: t.attention,
    };
  },
};
