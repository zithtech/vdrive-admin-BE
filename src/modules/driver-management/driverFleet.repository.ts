import { query } from '../../shared/database';
import { getRedisClient } from '../../shared/redis';
import { logger } from '../../shared/logger';
import { likePattern } from '../../shared/listQuery';
import { DRIVER_LIST_COLUMNS, mapDriverListRow } from './driverManagement.repository';
import { COMPLIANCE_LATERAL, HAS_ISSUE, ISSUE_COUNT_COLUMNS, issueCountsFrom, NEEDS_ATTENTION } from './driverCompliance';

/**
 * The onboarded fleet, as the Drivers page shows it. Mirrors `isOnboardingCompleted` in the
 * admin frontend: applicants and rejected drivers are left out, and legacy drivers without an
 * onboarding status count when their account status is a fleet one.
 */
export const FLEET_CONDITION = `
  d.is_deleted = false
  AND d.status::text NOT IN ('pending', 'pending_verification', 'rejected')
  AND (
    (COALESCE(d.onboarding_status, '') <> ''
      AND UPPER(d.onboarding_status) IN ('ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'))
    OR (COALESCE(d.onboarding_status, '') = ''
      AND d.status::text IN ('active', 'inactive', 'suspended', 'blocked'))
  )`;

export const FLEET_STATUSES = ['active', 'inactive', 'suspended', 'blocked'] as const;
export const FLEET_SOURCES = ['app', 'web', 'offline'] as const;
export const FLEET_VIEWS = ['all', 'active', 'online', 'restricted', 'attention'] as const;
export type FleetView = (typeof FLEET_VIEWS)[number];

/** Rows a single CSV export may hold. */
export const FLEET_EXPORT_MAX_ROWS = 10_000;

const ACTIVE_SUBSCRIPTION = `(
  SELECT ds.id FROM driver_subscriptions ds
  WHERE ds.driver_id = d.id AND ds.status = 'active'
  ORDER BY ds.expiry_date DESC NULLS LAST
  LIMIT 1
)`;

const ACTIVE_PLAN_NAME = `(
  SELECT rp.plan_name FROM driver_subscriptions ds
  JOIN recharge_plans rp ON ds.plan_id = rp.id
  WHERE ds.id = ${ACTIVE_SUBSCRIPTION}
)`;

const ACTIVE_PLAN_EXPIRY = `(SELECT ds.expiry_date FROM driver_subscriptions ds WHERE ds.id = ${ACTIVE_SUBSCRIPTION})`;

const RIDE_WALLET_BALANCE = `(
  SELECT COALESCE(drw.available_balance, 0) FROM driver_ride_wallets drw WHERE drw.driver_id = d.id LIMIT 1
)`;

const CITY = `NULLIF(TRIM(to_jsonb(d)->'address'->>'city'), '')`;

/** Sort keys the client may ask for, mapped to SQL. Anything else falls back to newest first. */
const SORTS: Record<string, string> = {
  name: `LOWER(COALESCE(NULLIF(d.full_name, ''), CONCAT_WS(' ', d.first_name, d.last_name)))`,
  status: 'd.status::text',
  rating: 'COALESCE(d.rating, 0)',
  earnings: 'COALESCE(d.total_earnings, 0)',
  trips: 'COALESCE(d.total_trips, 0)',
  wallet: `COALESCE(${RIDE_WALLET_BALANCE}, 0)`,
  plan_expiry: ACTIVE_PLAN_EXPIRY,
  city: `LOWER(${CITY})`,
  last_active: 'd.last_active',
  joined: 'd.created_at',
};

export interface FleetQuery {
  page: number;
  limit: number;
  view: FleetView;
  search?: string;
  statuses: string[];
  plans: string[];
  sources: string[];
  /** Compared case-insensitively against address.city. */
  cities: string[];
  ratingMin?: number;
  ratingMax?: number;
  /** YYYY-MM-DD, inclusive, in India time. */
  joinedFrom?: string;
  joinedTo?: string;
  /** Compliance issue codes; narrows the Needs attention view. */
  issues: string[];
  sort: string;
  order: 'asc' | 'desc';
}

/** Ids of drivers whose app is connected now (the live map's source). Null if Redis can't be read. */
async function onlineDriverIds(): Promise<string[] | null> {
  try {
    return await getRedisClient().smembers('online_drivers');
  } catch (err) {
    logger.warn(`Fleet: could not read online drivers from Redis: ${(err as Error).message}`);
    return null;
  }
}

/**
 * Builds the WHERE clause for every filter except the view tab, and the SQL for each view.
 * `online` is bound as a parameter so the Online view and its count use the same set.
 */
function buildFilters(q: FleetQuery, online: string[]) {
  const where: string[] = [FLEET_CONDITION];
  const params: unknown[] = [];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (q.search) {
    const term = add(likePattern(q.search));
    where.push(`(
      d.full_name ILIKE ${term} OR d.first_name ILIKE ${term} OR d.last_name ILIKE ${term}
      OR CONCAT_WS(' ', d.first_name, d.last_name) ILIKE ${term}
      OR d.phone_number ILIKE ${term} OR d.email ILIKE ${term}
      OR d.t2d_id ILIKE ${term} OR d.id::text ILIKE ${term}
    )`);
  }
  if (q.statuses.length) where.push(`d.status::text = ANY(${add(q.statuses)}::text[])`);
  if (q.sources.length) {
    // Drivers created before signup_source existed signed up in the app.
    where.push(`COALESCE(NULLIF(LOWER(d.signup_source), ''), 'app') = ANY(${add(q.sources)}::text[])`);
  }
  if (q.plans.length) where.push(`${ACTIVE_PLAN_NAME} = ANY(${add(q.plans)}::text[])`);
  if (q.cities.length) {
    where.push(`LOWER(${CITY}) = ANY(${add(q.cities.map((c) => c.toLowerCase()))}::text[])`);
  }
  if (q.ratingMin !== undefined) where.push(`COALESCE(d.rating, 0) >= ${add(q.ratingMin)}`);
  if (q.ratingMax !== undefined) where.push(`COALESCE(d.rating, 0) <= ${add(q.ratingMax)}`);
  if (q.joinedFrom) where.push(`(d.created_at AT TIME ZONE 'Asia/Kolkata')::date >= ${add(q.joinedFrom)}::date`);
  if (q.joinedTo) where.push(`(d.created_at AT TIME ZONE 'Asia/Kolkata')::date <= ${add(q.joinedTo)}::date`);

  const onlineParam = add(online);
  const views: Record<FleetView, string> = {
    all: 'TRUE',
    active: `d.status::text = 'active'`,
    online: `d.id::text = ANY(${onlineParam}::text[])`,
    restricted: `d.status::text <> 'active'`,
    // The issue filter is bound only when this view is shown, so every bound parameter is used.
    attention:
      q.view === 'attention' && q.issues.length ? `(${NEEDS_ATTENTION} AND ${HAS_ISSUE(add(q.issues))})` : NEEDS_ATTENTION,
  };

  return { where: where.join('\n  AND '), params, views };
}

function orderBy(q: FleetQuery) {
  const sortSql = SORTS[q.sort] ?? SORTS.joined;
  const dir = q.order === 'asc' ? 'ASC' : 'DESC';
  return `ORDER BY ${sortSql} ${dir} NULLS LAST, d.id ${dir}`;
}

export interface FleetExportRow {
  t2d_id: string | null;
  name: string | null;
  phone_number: string | null;
  email: string | null;
  status: string;
  status_reason: string | null;
  city: string | null;
  source: string;
  rating: string | null;
  total_trips: number | null;
  total_earnings: string | null;
  wallet_balance: string | null;
  plan_name: string | null;
  plan_expiry: string | null;
  online: boolean;
  last_active: string | null;
  joined_at: string;
  compliance: { code: string; severity: string; doc_type?: string; date?: string; value?: number }[];
}

export const DriverFleetRepository = {
  /** One page of fleet drivers plus how many match each view tab under the same filters. */
  async findPage(q: FleetQuery) {
    const online = await onlineDriverIds();
    const { where, params, views } = buildFilters(q, online ?? []);
    const limitParam = `$${params.length + 1}`;
    const offsetParam = `$${params.length + 2}`;

    const [rows, counts] = await Promise.all([
      query(
        `SELECT ${DRIVER_LIST_COLUMNS},
           (${views.online}) AS online_now,
           c.compliance
         FROM drivers d
         ${COMPLIANCE_LATERAL}
         WHERE ${where} AND ${views[q.view]}
         ${orderBy(q)}
         LIMIT ${limitParam} OFFSET ${offsetParam}`,
        [...params, q.limit, (q.page - 1) * q.limit]
      ),
      query(
        `SELECT
           COUNT(*)::int AS "all",
           COUNT(*) FILTER (WHERE ${views.active})::int AS active,
           COUNT(*) FILTER (WHERE ${views.online})::int AS online,
           COUNT(*) FILTER (WHERE ${views.restricted})::int AS restricted,
           COUNT(*) FILTER (WHERE ${NEEDS_ATTENTION})::int AS attention,
           COUNT(*) FILTER (WHERE ${views.attention})::int AS attention_view,
           ${ISSUE_COUNT_COLUMNS}
         FROM drivers d
         ${COMPLIANCE_LATERAL}
         WHERE ${where}`,
        params
      ),
    ]);

    const c0 = counts.rows[0];
    const viewCounts: Record<FleetView, number> = {
      all: c0.all,
      active: c0.active,
      online: c0.online,
      restricted: c0.restricted,
      attention: c0.attention,
    };

    return {
      drivers: await Promise.all(rows.rows.map(mapDriverListRow)),
      // With an issue filter the list is narrower than the Needs attention tab's own count.
      total: q.view === 'attention' ? c0.attention_view : viewCounts[q.view],
      counts: viewCounts,
      /** Drivers with each issue code, under the same filters. */
      issueCounts: issueCountsFrom(c0),
      /** False when the online set couldn't be read, so "online" numbers mean nothing. */
      liveAvailable: online !== null,
    };
  },

  /** Every driver matching the query (no paging), with flat columns for a CSV file. */
  async findForExport(q: FleetQuery): Promise<{ rows: FleetExportRow[]; truncated: boolean }> {
    const online = await onlineDriverIds();
    const { where, params, views } = buildFilters(q, online ?? []);
    const limitParam = `$${params.length + 1}`;
    const result = await query(
      `SELECT
         d.t2d_id,
         COALESCE(NULLIF(d.full_name, ''), CONCAT_WS(' ', d.first_name, d.last_name)) AS name,
         d.phone_number,
         d.email,
         d.status::text AS status,
         d.status_reason,
         ${CITY} AS city,
         COALESCE(NULLIF(LOWER(d.signup_source), ''), 'app') AS source,
         d.rating::text AS rating,
         d.total_trips,
         d.total_earnings::text AS total_earnings,
         ${RIDE_WALLET_BALANCE}::text AS wallet_balance,
         ${ACTIVE_PLAN_NAME} AS plan_name,
         ${ACTIVE_PLAN_EXPIRY}::text AS plan_expiry,
         (${views.online}) AS online,
         d.last_active::text AS last_active,
         d.created_at::text AS joined_at,
         c.compliance
       FROM drivers d
       ${COMPLIANCE_LATERAL}
       WHERE ${where} AND ${views[q.view]}
       ${orderBy(q)}
       LIMIT ${limitParam}`,
      [...params, FLEET_EXPORT_MAX_ROWS + 1]
    );
    const rows = result.rows as FleetExportRow[];
    return { rows: rows.slice(0, FLEET_EXPORT_MAX_ROWS), truncated: rows.length > FLEET_EXPORT_MAX_ROWS };
  },

  /** Whole-fleet numbers for the stat cards, plus the options the filters offer. */
  async getStats() {
    const [totals, plans, cities, ids, online] = await Promise.all([
      query(
        `SELECT
           COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE d.status::text = 'active')::int AS active,
           COUNT(*) FILTER (WHERE d.status::text IN ('suspended', 'blocked'))::int AS restricted,
           COUNT(*) FILTER (WHERE d.created_at >= NOW() - INTERVAL '7 days')::int AS new_this_week,
           COUNT(*) FILTER (WHERE ${NEEDS_ATTENTION})::int AS attention
         FROM drivers d
         ${COMPLIANCE_LATERAL}
         WHERE ${FLEET_CONDITION}`
      ),
      query(
        `SELECT DISTINCT rp.plan_name
         FROM driver_subscriptions ds
         JOIN recharge_plans rp ON ds.plan_id = rp.id
         JOIN drivers d ON d.id = ds.driver_id
         WHERE ds.status = 'active' AND rp.plan_name IS NOT NULL AND ${FLEET_CONDITION}
         ORDER BY rp.plan_name`
      ),
      // One spelling per city (the most common), so "chennai" and "Chennai" are one option.
      query(
        `SELECT city FROM (
           SELECT ${CITY} AS city, LOWER(${CITY}) AS k, COUNT(*) AS n
           FROM drivers d
           WHERE ${FLEET_CONDITION} AND ${CITY} IS NOT NULL
           GROUP BY 1, 2
         ) c
         WHERE c.city IS NOT NULL
         ORDER BY c.k, c.n DESC`
      ),
      query(`SELECT d.id::text AS id FROM drivers d WHERE ${FLEET_CONDITION}`),
      onlineDriverIds(),
    ]);

    const onlineSet = online ? new Set(online) : null;
    const seen = new Set<string>();
    const cityOptions: string[] = [];
    for (const { city } of cities.rows as { city: string }[]) {
      const key = city.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cityOptions.push(city);
    }

    const t = totals.rows[0];
    return {
      total: t.total,
      active: t.active,
      restricted: t.restricted,
      newThisWeek: t.new_this_week,
      attention: t.attention,
      online: onlineSet ? ids.rows.filter((r: { id: string }) => onlineSet.has(r.id)).length : null,
      plans: plans.rows.map((r: { plan_name: string }) => r.plan_name),
      cities: cityOptions,
    };
  },
};
