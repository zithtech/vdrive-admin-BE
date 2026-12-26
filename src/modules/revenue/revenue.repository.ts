// src/modules/revenue/revenue.repository.ts
import { query } from '../../shared/database';

/**
 * T2Drive revenue = real money paid in through Razorpay, and nothing else:
 *   RIDE_RECHARGE    driver ride-wallet recharge (ride_recharge_payments, PAID)
 *   DRIVER_TOPUP     driver main-wallet top-up  (driver_wallet_transactions TOPUP)
 *   CUSTOMER_TOPUP   customer wallet top-up     (user_wallet_transactions WALLET_TOPUP)
 * Trip amounts, penalties and ride commission are NOT revenue: they are paid out of wallet
 * money already counted at top-up.
 *
 * "Credits given" are wallet credits with no money coming in (refunds, compensation, admin
 * credits, referral rewards, promo bonus ride value). Shown apart, never added to revenue.
 *
 * Read-only. Amounts are integer paise. Dates are India time (Asia/Kolkata).
 */

export const TZ = 'Asia/Kolkata';
export type RevenueSource = 'RIDE_RECHARGE' | 'DRIVER_TOPUP' | 'CUSTOMER_TOPUP';
export const REVENUE_SOURCES: RevenueSource[] = ['RIDE_RECHARGE', 'DRIVER_TOPUP', 'CUSTOMER_TOPUP'];
export type Group = 'day' | 'week' | 'month';

/** One row per payment received. Top-ups count only with a Razorpay order reference. */
const PAYMENTS_SQL = `
  SELECT 'RIDE_RECHARGE'::text AS source, r.id::text AS id, 'DRIVER'::text AS party_type, r.driver_id::text AS party_id,
         ROUND(r.actual_payment_amount * 100)::bigint AS amount_paise,
         COALESCE(r.credited_at, r.updated_at, r.created_at) AS paid_at,
         r.gateway_payment_id AS payment_ref, r.gateway_order_id AS order_ref,
         p.plan_name, ROUND(COALESCE(r.ride_value, 0) * 100)::bigint AS ride_value_paise,
         ROUND(COALESCE(r.bonus_ride_value, 0) * 100)::bigint AS bonus_ride_value_paise, r.promo_code
    FROM ride_recharge_payments r
    LEFT JOIN ride_recharge_plans p ON p.id = r.recharge_plan_id
   WHERE r.payment_status = 'PAID'
  UNION ALL
  SELECT 'DRIVER_TOPUP', t.id::text, 'DRIVER', t.driver_id::text, ROUND(t.amount * 100)::bigint, t.created_at,
         NULL, t.reference_id, NULL, NULL, NULL, NULL
    FROM driver_wallet_transactions t
   WHERE t.transaction_type = 'TOPUP' AND t.amount > 0 AND t.reference_id IS NOT NULL
  UNION ALL
  SELECT 'CUSTOMER_TOPUP', t.id::text, 'CUSTOMER', t.user_id::text, ROUND(t.amount * 100)::bigint, t.created_at,
         NULL, t.reference_id, NULL, NULL, NULL, NULL
    FROM user_wallet_transactions t
   WHERE t.transaction_type = 'WALLET_TOPUP' AND t.amount > 0 AND t.reference_id IS NOT NULL`;

/** Wallet credits with no money in. unit CASH = wallet rupees; RIDE_VALUE = ride-wallet value. */
const CREDITS_SQL = `
  SELECT t.transaction_type::text AS type, 'CASH'::text AS unit, t.id::text AS id, 'CUSTOMER'::text AS party_type,
         t.user_id::text AS party_id, ROUND(t.amount * 100)::bigint AS amount_paise, t.created_at AS credited_at,
         t.description
    FROM user_wallet_transactions t
   WHERE t.transaction_type IN ('REFUND_CREDIT') AND t.amount > 0
  UNION ALL
  SELECT t.transaction_type, 'CASH', t.id::text, 'DRIVER', t.driver_id::text, ROUND(t.amount * 100)::bigint,
         t.created_at, t.description
    FROM driver_wallet_transactions t
   WHERE t.transaction_type IN ('REFUND_CREDIT', 'CANCELLATION_COMPENSATION', 'ADMIN_CREDIT', 'PENALTY_REVERSAL')
     AND t.amount > 0
  UNION ALL
  SELECT 'REFERRAL_REWARD', 'CASH', rr.id::text, 'CUSTOMER', rr.user_id::text,
         ROUND(rr.reward_amount * 100)::bigint, COALESCE(rr.credited_at, rr.created_at), rr.reward_type
    FROM referral_rewards rr
   WHERE rr.reward_status = 'CREDITED' AND rr.reward_amount > 0
  UNION ALL
  SELECT CASE w.source WHEN 'ADMIN_ADJUSTMENT' THEN 'RIDE_ADMIN_CREDIT' ELSE 'RIDE_' || w.source END,
         'RIDE_VALUE', w.id::text, 'DRIVER', w.driver_id::text, ROUND(w.amount * 100)::bigint, w.created_at,
         w.description
    FROM ride_wallet_transactions w
   WHERE w.transaction_type = 'CREDIT' AND w.source IN ('PROMO_BONUS', 'REFERRAL_REWARD', 'ADMIN_ADJUSTMENT')
     AND w.amount > 0`;

/** Person columns for a row with party_type / party_id (text). */
const PARTY_JOIN = `
  LEFT JOIN users u   ON x.party_type = 'CUSTOMER' AND u.id::text = x.party_id
  LEFT JOIN drivers d ON x.party_type = 'DRIVER'   AND d.id::text = x.party_id`;
const PARTY_COLS = `
  CASE WHEN x.party_type = 'DRIVER'
       THEN COALESCE(NULLIF(d.full_name, ''), NULLIF(TRIM(CONCAT(d.first_name, ' ', d.last_name)), ''))
       ELSE COALESCE(NULLIF(u.full_name, ''), NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '')) END AS party_name,
  CASE WHEN x.party_type = 'DRIVER' THEN d.phone_number ELSE u.phone_number END AS party_phone,
  CASE WHEN x.party_type = 'DRIVER' THEN d.t2d_id ELSE u.user_code END AS party_code`;

export interface Range {
  /** YYYY-MM-DD, India time, inclusive. */
  from: string;
  to: string;
}

/** WHERE clause for a date column over an India-time day range; pushes its two params. */
const inRange = (col: string, r: Range, params: unknown[]) => {
  params.push(r.from, r.to);
  const a = params.length - 1;
  const b = params.length;
  return `${col} >= ($${a}::date)::timestamp AT TIME ZONE '${TZ}' AND ${col} < ($${b}::date + 1)::timestamp AT TIME ZONE '${TZ}'`;
};

/** The same-length period just before a range (for "vs previous period"). */
export const previousRange = (r: Range): Range => {
  const day = 86_400_000;
  const from = Date.parse(`${r.from}T00:00:00Z`);
  const to = Date.parse(`${r.to}T00:00:00Z`);
  const days = Math.round((to - from) / day) + 1;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: iso(from - days * day), to: iso(from - day) };
};

const totalsBySource = async (r: Range) => {
  const params: unknown[] = [];
  const res = await query(
    `SELECT x.source, COUNT(*)::int AS count, COALESCE(SUM(x.amount_paise), 0)::bigint AS amount_paise,
            COUNT(DISTINCT x.party_type || ':' || x.party_id)::int AS payers
       FROM (${PAYMENTS_SQL}) x
      WHERE ${inRange('x.paid_at', r, params)}
      GROUP BY x.source`,
    params
  );
  const by: Record<RevenueSource, { count: number; amount_paise: number; payers: number }> = {
    RIDE_RECHARGE: { count: 0, amount_paise: 0, payers: 0 },
    DRIVER_TOPUP: { count: 0, amount_paise: 0, payers: 0 },
    CUSTOMER_TOPUP: { count: 0, amount_paise: 0, payers: 0 },
  };
  for (const row of res.rows) {
    by[row.source as RevenueSource] = {
      count: row.count,
      amount_paise: Number(row.amount_paise),
      payers: row.payers,
    };
  }
  const total = REVENUE_SOURCES.reduce(
    (t, s) => ({ count: t.count + by[s].count, amount_paise: t.amount_paise + by[s].amount_paise }),
    { count: 0, amount_paise: 0 }
  );
  return { by_source: by, total };
};

export interface ListFilter extends Range {
  page: number;
  limit: number;
  sources?: RevenueSource[];
  partyType?: 'CUSTOMER' | 'DRIVER';
  partyId?: string;
  search?: string;
}

export const RevenueRepository = {
  /** Totals for the range, the previous period of the same length, and credits given. */
  async summary(r: Range) {
    const prev = previousRange(r);
    const [current, previous, credits] = await Promise.all([
      totalsBySource(r),
      totalsBySource(prev),
      (async () => {
        const params: unknown[] = [];
        const c = await query(
          `SELECT x.unit, COUNT(*)::int AS count, COALESCE(SUM(x.amount_paise), 0)::bigint AS amount_paise
             FROM (${CREDITS_SQL}) x WHERE ${inRange('x.credited_at', r, params)} GROUP BY x.unit`,
          params
        );
        const out = { CASH: { count: 0, amount_paise: 0 }, RIDE_VALUE: { count: 0, amount_paise: 0 } };
        for (const row of c.rows) out[row.unit as 'CASH' | 'RIDE_VALUE'] = { count: row.count, amount_paise: Number(row.amount_paise) };
        return out;
      })(),
    ]);
    return { range: r, ...current, previous: { range: prev, ...previous }, credits_given: credits };
  },

  /** Revenue per day / week / month (India time), one value per source, gaps filled with 0. */
  async timeseries(r: Range, group: Group) {
    const params: unknown[] = [];
    const where = inRange('x.paid_at', r, params);
    params.push(group);
    const g = params.length;
    const res = await query(
      `WITH buckets AS (
         SELECT generate_series(date_trunc($${g}, $1::date::timestamp), date_trunc($${g}, $2::date::timestamp),
                                ('1 ' || $${g})::interval) AS bucket
       ),
       paid AS (
         SELECT date_trunc($${g}, x.paid_at AT TIME ZONE '${TZ}') AS bucket, x.source, x.amount_paise
           FROM (${PAYMENTS_SQL}) x WHERE ${where}
       )
       SELECT to_char(b.bucket, 'YYYY-MM-DD') AS period,
              COALESCE(SUM(p.amount_paise) FILTER (WHERE p.source = 'RIDE_RECHARGE'), 0)::bigint AS ride_recharge_paise,
              COALESCE(SUM(p.amount_paise) FILTER (WHERE p.source = 'DRIVER_TOPUP'), 0)::bigint AS driver_topup_paise,
              COALESCE(SUM(p.amount_paise) FILTER (WHERE p.source = 'CUSTOMER_TOPUP'), 0)::bigint AS customer_topup_paise,
              COALESCE(SUM(p.amount_paise), 0)::bigint AS total_paise,
              COUNT(p.source)::int AS count
         FROM buckets b LEFT JOIN paid p ON p.bucket = b.bucket
        GROUP BY b.bucket ORDER BY b.bucket`,
      params
    );
    return {
      range: r,
      group,
      points: res.rows.map((row: any) => ({
        period: row.period,
        ride_recharge_paise: Number(row.ride_recharge_paise),
        driver_topup_paise: Number(row.driver_topup_paise),
        customer_topup_paise: Number(row.customer_topup_paise),
        total_paise: Number(row.total_paise),
        count: row.count,
      })),
    };
  },

  /** Every payment received, newest first, with the person. `limit` up to 10,000 for exports. */
  async listPayments(f: ListFilter) {
    const params: unknown[] = [];
    const where = [inRange('x.paid_at', f, params)];
    if (f.sources?.length) {
      params.push(f.sources);
      where.push(`x.source = ANY($${params.length}::text[])`);
    }
    if (f.partyType) {
      params.push(f.partyType);
      where.push(`x.party_type = $${params.length}`);
    }
    if (f.partyId) {
      params.push(f.partyId);
      where.push(`x.party_id = $${params.length}`);
    }
    if (f.search) {
      params.push(`%${f.search}%`);
      const i = params.length;
      where.push(`(COALESCE(u.full_name, '') ILIKE $${i} OR COALESCE(u.phone_number, '') ILIKE $${i}
        OR COALESCE(u.user_code, '') ILIKE $${i} OR COALESCE(d.full_name, '') ILIKE $${i}
        OR COALESCE(d.phone_number, '') ILIKE $${i} OR COALESCE(d.t2d_id, '') ILIKE $${i}
        OR COALESCE(x.payment_ref, '') ILIKE $${i} OR COALESCE(x.order_ref, '') ILIKE $${i})`);
    }
    const from = `FROM (${PAYMENTS_SQL}) x ${PARTY_JOIN} WHERE ${where.join(' AND ')}`;
    const offset = (f.page - 1) * f.limit;
    const [rows, count] = await Promise.all([
      query(
        `SELECT x.*, ${PARTY_COLS} ${from} ORDER BY x.paid_at DESC, x.id
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, f.limit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total, COALESCE(SUM(x.amount_paise), 0)::bigint AS amount_paise ${from}`, params),
    ]);
    const total = count.rows[0]?.total ?? 0;
    return {
      items: rows.rows.map((row: any) => ({
        ...row,
        amount_paise: Number(row.amount_paise),
        ride_value_paise: row.ride_value_paise == null ? null : Number(row.ride_value_paise),
        bonus_ride_value_paise: row.bonus_ride_value_paise == null ? null : Number(row.bonus_ride_value_paise),
      })),
      total,
      amount_paise: Number(count.rows[0]?.amount_paise ?? 0),
      page: f.page,
      limit: f.limit,
      total_pages: Math.ceil(total / f.limit),
    };
  },

  /** Credits given (no money in), newest first. */
  async listCredits(f: Omit<ListFilter, 'sources'> & { type?: string; unit?: 'CASH' | 'RIDE_VALUE' }) {
    const params: unknown[] = [];
    const where = [inRange('x.credited_at', f, params)];
    if (f.type) {
      params.push(f.type);
      where.push(`x.type = $${params.length}`);
    }
    if (f.unit) {
      params.push(f.unit);
      where.push(`x.unit = $${params.length}`);
    }
    if (f.partyType) {
      params.push(f.partyType);
      where.push(`x.party_type = $${params.length}`);
    }
    if (f.search) {
      params.push(`%${f.search}%`);
      const i = params.length;
      where.push(`(COALESCE(u.full_name, '') ILIKE $${i} OR COALESCE(u.phone_number, '') ILIKE $${i}
        OR COALESCE(d.full_name, '') ILIKE $${i} OR COALESCE(d.phone_number, '') ILIKE $${i}
        OR COALESCE(d.t2d_id, '') ILIKE $${i} OR COALESCE(x.description, '') ILIKE $${i})`);
    }
    const from = `FROM (${CREDITS_SQL}) x ${PARTY_JOIN} WHERE ${where.join(' AND ')}`;
    const offset = (f.page - 1) * f.limit;
    const [rows, count, byType] = await Promise.all([
      query(
        `SELECT x.*, ${PARTY_COLS} ${from} ORDER BY x.credited_at DESC, x.id
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, f.limit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total ${from}`, params),
      query(
        `SELECT x.type, x.unit, COUNT(*)::int AS count, COALESCE(SUM(x.amount_paise), 0)::bigint AS amount_paise
           ${from} GROUP BY x.type, x.unit ORDER BY 4 DESC`,
        params
      ),
    ]);
    const total = count.rows[0]?.total ?? 0;
    return {
      items: rows.rows.map((row: any) => ({ ...row, amount_paise: Number(row.amount_paise) })),
      by_type: byType.rows.map((row: any) => ({ ...row, amount_paise: Number(row.amount_paise) })),
      total,
      page: f.page,
      limit: f.limit,
      total_pages: Math.ceil(total / f.limit),
    };
  },

  /** People who paid in the most over the range. */
  async topPayers(r: Range, partyType: 'CUSTOMER' | 'DRIVER', limit: number) {
    const params: unknown[] = [];
    const where = inRange('x.paid_at', r, params);
    params.push(partyType, limit);
    const res = await query(
      `SELECT x.party_type, x.party_id, ${PARTY_COLS},
              COUNT(*)::int AS count, SUM(x.amount_paise)::bigint AS amount_paise, MAX(x.paid_at) AS last_paid_at
         FROM (${PAYMENTS_SQL}) x ${PARTY_JOIN}
        WHERE ${where} AND x.party_type = $${params.length - 1}
        GROUP BY x.party_type, x.party_id, u.full_name, u.first_name, u.last_name, u.phone_number, u.user_code,
                 d.full_name, d.first_name, d.last_name, d.phone_number, d.t2d_id
        ORDER BY amount_paise DESC LIMIT $${params.length}`,
      params
    );
    return res.rows.map((row: any) => ({ ...row, amount_paise: Number(row.amount_paise) }));
  },

  /** Month-by-month revenue by source for one calendar year (India time), with credits given. */
  async statement(year: number) {
    const r: Range = { from: `${year}-01-01`, to: `${year}-12-31` };
    const series = await this.timeseries(r, 'month');
    const params: unknown[] = [];
    const where = inRange('x.credited_at', r, params);
    const credits = await query(
      `SELECT to_char(date_trunc('month', x.credited_at AT TIME ZONE '${TZ}'), 'YYYY-MM-DD') AS period,
              COALESCE(SUM(x.amount_paise) FILTER (WHERE x.unit = 'CASH'), 0)::bigint AS cash_credits_paise,
              COALESCE(SUM(x.amount_paise) FILTER (WHERE x.unit = 'RIDE_VALUE'), 0)::bigint AS ride_value_credits_paise
         FROM (${CREDITS_SQL}) x WHERE ${where} GROUP BY 1`,
      params
    );
    const byMonth = new Map(credits.rows.map((row: any) => [row.period, row]));
    const months = series.points.map((p) => {
      const c: any = byMonth.get(p.period);
      return {
        ...p,
        cash_credits_paise: Number(c?.cash_credits_paise ?? 0),
        ride_value_credits_paise: Number(c?.ride_value_credits_paise ?? 0),
      };
    });
    const sum = (k: keyof (typeof months)[number]) => months.reduce((t, m) => t + Number(m[k] || 0), 0);
    return {
      year,
      months,
      totals: {
        ride_recharge_paise: sum('ride_recharge_paise'),
        driver_topup_paise: sum('driver_topup_paise'),
        customer_topup_paise: sum('customer_topup_paise'),
        total_paise: sum('total_paise'),
        count: sum('count'),
        cash_credits_paise: sum('cash_credits_paise'),
        ride_value_credits_paise: sum('ride_value_credits_paise'),
      },
    };
  },

  /**
   * Payment checks (read-only):
   *  - the same Razorpay order counted more than once;
   *  - a recharge marked PAID with no Razorpay payment id;
   *  - recharge orders still CREATED / PENDING after a day (paid at Razorpay but never confirmed?).
   */
  async checks() {
    const [dupes, noPaymentId, stale] = await Promise.all([
      query(
        `SELECT x.order_ref, COUNT(*)::int AS count, array_agg(x.source) AS sources,
                SUM(x.amount_paise)::bigint AS amount_paise
           FROM (${PAYMENTS_SQL}) x WHERE x.order_ref IS NOT NULL
          GROUP BY x.order_ref HAVING COUNT(*) > 1 ORDER BY 2 DESC LIMIT 200`
      ),
      query(
        `SELECT r.id, r.driver_id, ROUND(r.actual_payment_amount * 100)::bigint AS amount_paise, r.gateway_order_id,
                COALESCE(r.credited_at, r.updated_at, r.created_at) AS paid_at
           FROM ride_recharge_payments r
          WHERE r.payment_status = 'PAID' AND COALESCE(r.gateway_payment_id, '') = ''
          ORDER BY 5 DESC LIMIT 200`
      ),
      query(
        `SELECT r.id, r.driver_id, r.payment_status, ROUND(r.actual_payment_amount * 100)::bigint AS amount_paise,
                r.gateway_order_id, r.created_at
           FROM ride_recharge_payments r
          WHERE r.payment_status IN ('CREATED', 'PENDING') AND r.created_at < NOW() - INTERVAL '1 day'
          ORDER BY r.created_at DESC LIMIT 200`
      ),
    ]);
    const num = (rows: any[]) => rows.map((row) => ({ ...row, amount_paise: Number(row.amount_paise) }));
    return {
      ok: dupes.rows.length === 0 && noPaymentId.rows.length === 0,
      duplicate_orders: num(dupes.rows),
      paid_without_payment_id: num(noPaymentId.rows),
      stale_unpaid_orders: num(stale.rows),
    };
  },
};
