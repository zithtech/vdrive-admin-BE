import { query } from '../../shared/database';
import { TRIP_IN_PROGRESS } from './riderList.repository';

/**
 * Read-only lookups for the rider profile page: trips, wallet and refunds, coupons and
 * referrals, ratings and support tickets, SOS alerts, and the overview's open items.
 * Every query is keyed on the rider's UUID (users.id), and every column is listed: no
 * secrets, payment-gateway payloads or idempotency keys leave the database.
 */

export const RIDER_TRIP_GROUPS = ['all', 'active', 'completed', 'cancelled'] as const;
export type RiderTripGroup = (typeof RIDER_TRIP_GROUPS)[number];
export const RIDER_TRIPS_MAX_LIMIT = 50;
export const RIDER_WALLET_MAX_LIMIT = 50;

const REVIEW_LIMIT = 25;
const TICKET_LIMIT = 20;
const SOS_LIMIT = 50;
const COUPON_LIMIT = 50;
const REFERRAL_LIMIT = 50;
const FINANCE_LIMIT = 25;

const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');
const ACTIVE_STATUSES = sqlList(['REQUESTED', ...TRIP_IN_PROGRESS]);
const CANCELLED_STATUSES = sqlList(['CANCELLED', 'MID_CANCELLED']);
const SOS_CLOSED = sqlList(['RESOLVED', 'CANCELLED']);
const TICKET_CLOSED = sqlList(['resolved', 'closed']);
/** Penalties the rider owes now (the user API's BLOCKING_PENALTY_STATUSES); ones under review aren't owed yet. */
const OWED = `p.status IN ('APPROVED', 'PARTIALLY_PAID') AND p.outstanding_paise > 0`;

const GROUP_WHERE: Record<RiderTripGroup, string> = {
  all: 'TRUE',
  active: `t.trip_status::text IN (${ACTIVE_STATUSES})`,
  completed: `t.trip_status::text = 'COMPLETED'`,
  cancelled: `t.trip_status::text IN (${CANCELLED_STATUSES})`,
};

/** What a trip cost: the finalised fare, else what was paid, else the quote (as the rider list). */
const FARE = 'COALESCE(NULLIF(t.final_total_fare_paise, 0) / 100.0, NULLIF(t.paid_amount, 0), t.total_fare)';
const DRIVER_NAME = `COALESCE(NULLIF(TRIM(d.full_name), ''), NULLIF(CONCAT_WS(' ', d.first_name, d.last_name), ''))`;
const USER_NAME = `COALESCE(NULLIF(TRIM(x.full_name), ''), NULLIF(CONCAT_WS(' ', x.first_name, x.last_name), ''))`;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

let tableCache: Record<string, boolean> = {};
/** Tables some environments don't have yet (finance and SOS-handling migrations). */
async function hasTable(name: string): Promise<boolean> {
  if (tableCache[name] === undefined) {
    const r = await query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${name}`]);
    tableCache[name] = !!r.rows[0]?.ok;
  }
  return tableCache[name];
}
/** Tests only. */
export const resetRiderInsightsCache = () => {
  tableCache = {};
};

export interface RiderTripRow {
  trip_id: string;
  trip_code: string | null;
  trip_status: string;
  ride_type: string | null;
  service_type: string | null;
  booking_type: string | null;
  pickup_address: string | null;
  drop_address: string | null;
  scheduled_start_time: string | null;
  created_at: string;
  ended_at: string | null;
  distance_km: number | null;
  fare: number;
  discount: number;
  coupon_code: string | null;
  payment_status: string | null;
  cancel_by: string | null;
  cancel_reason: string | null;
  driver_id: string | null;
  driver_code: string | null;
  driver_name: string | null;
  /** The driver's rating of the rider. */
  rating_received: number | null;
  /** The rider's rating of the driver. */
  rating_given: number | null;
}

export const RiderInsightsRepository = {
  async getTrips(userId: string, group: RiderTripGroup, page: number, limit: number) {
    const offset = (page - 1) * limit;
    const [rows, summary] = await Promise.all([
      query(
        `SELECT t.trip_id, t.trip_code, t.trip_status::text AS trip_status, t.ride_type::text AS ride_type,
                t.service_type::text AS service_type, t.booking_type::text AS booking_type,
                t.pickup_address, t.drop_address, t.scheduled_start_time, t.created_at,
                COALESCE(t.actual_drop_time, t.ended_at) AS ended_at, t.distance_km::float AS distance_km,
                ${FARE}::float AS fare, COALESCE(t.discount, 0)::float AS discount, t.coupon_code,
                t.payment_status::text AS payment_status, t.cancel_by::text AS cancel_by, t.cancel_reason,
                t.driver_id, d.t2d_id AS driver_code, ${DRIVER_NAME} AS driver_name,
                NULLIF(t.user_rating, 0)::float AS rating_received, NULLIF(t.driver_rating, 0)::float AS rating_given
           FROM trips t
           LEFT JOIN drivers d ON d.id = t.driver_id
          WHERE t.user_id = $1 AND ${GROUP_WHERE[group]}
          ORDER BY t.created_at DESC, t.trip_id
          LIMIT $2 OFFSET $3`,
        [userId, limit, offset]
      ),
      query(
        `SELECT
           COUNT(*)::int AS all,
           COUNT(*) FILTER (WHERE ${GROUP_WHERE.active})::int AS active,
           COUNT(*) FILTER (WHERE ${GROUP_WHERE.completed})::int AS completed,
           COUNT(*) FILTER (WHERE ${GROUP_WHERE.cancelled})::int AS cancelled,
           COUNT(*) FILTER (WHERE ${GROUP_WHERE.cancelled} AND t.cancel_by::text = 'USER')::int AS cancelled_by_rider,
           COALESCE(SUM(${FARE}) FILTER (WHERE ${GROUP_WHERE.completed}), 0)::float AS spent,
           COALESCE(SUM(COALESCE(t.discount, 0)) FILTER (WHERE ${GROUP_WHERE.completed}), 0)::float AS discounts,
           COUNT(*) FILTER (
             WHERE ${GROUP_WHERE.completed} AND COALESCE(t.payment_status::text, 'PENDING') IN ('PENDING', 'FAILED')
           )::int AS unpaid_completed
         FROM trips t
         WHERE t.user_id = $1`,
        [userId]
      ),
    ]);
    const s = summary.rows[0] || {};
    const counts = { all: s.all || 0, active: s.active || 0, completed: s.completed || 0, cancelled: s.cancelled || 0 };
    return {
      trips: rows.rows as RiderTripRow[],
      counts,
      summary: {
        spent: num(s.spent),
        discounts: num(s.discounts),
        cancelled_by_rider: s.cancelled_by_rider || 0,
        unpaid_completed: s.unpaid_completed || 0,
        average_fare: counts.completed ? num(s.spent) / counts.completed : 0,
      },
      pagination: { page, limit, total: counts[group] },
    };
  },

  async getWallet(userId: string, page: number, limit: number) {
    const offset = (page - 1) * limit;
    // Credit or debit from the balance movement when recorded, else from the sign and type.
    const direction = `CASE
        WHEN w.balance_after IS NOT NULL AND w.balance_before IS NOT NULL
          THEN CASE WHEN w.balance_after >= w.balance_before THEN 'credit' ELSE 'debit' END
        WHEN w.amount < 0 THEN 'debit'
        WHEN w.transaction_type ~* '(PAYMENT|DEBIT|DEDUCT|PENALTY|WITHDRAW)' THEN 'debit'
        ELSE 'credit' END`;
    // Totals count money that moved; the list and its page count show every row, failed ones too.
    const settled = `COALESCE(UPPER(w.status), 'COMPLETED') NOT IN ('FAILED', 'CANCELLED', 'REVERSED')`;
    const [withRefunds, withPenalties] = await Promise.all([hasTable('refunds'), hasTable('penalties')]);
    const [balance, txns, totals, refunds, penalties, reload] = await Promise.all([
      query(
        `SELECT COALESCE(uw.balance, u.wallet_balance, 0)::float AS balance, COALESCE(uw.currency, 'INR') AS currency,
                u.has_unpaid_penalty
           FROM users u LEFT JOIN user_wallets uw ON uw.user_id = u.id
          WHERE u.id = $1`,
        [userId]
      ),
      query(
        `SELECT w.id, w.transaction_type, w.source, ABS(w.amount)::float AS amount, ${direction} AS direction,
                w.description, w.reference_id, w.ride_id, t.trip_code, w.balance_after::float AS balance_after,
                w.status, w.created_at
           FROM user_wallet_transactions w
           LEFT JOIN trips t ON t.trip_id = w.ride_id
          WHERE w.user_id = $1
          ORDER BY w.created_at DESC, w.id
          LIMIT $2 OFFSET $3`,
        [userId, limit, offset]
      ),
      query(
        `SELECT COUNT(*)::int AS count,
                COALESCE(SUM(ABS(w.amount)) FILTER (WHERE ${settled} AND ${direction} = 'credit' AND w.transaction_type ~* 'TOP_?UP'), 0)::float AS topped_up,
                COALESCE(SUM(ABS(w.amount)) FILTER (WHERE ${settled} AND ${direction} = 'credit' AND w.transaction_type ~* 'REFUND'), 0)::float AS refunded,
                COALESCE(SUM(ABS(w.amount)) FILTER (WHERE ${settled} AND ${direction} = 'debit'), 0)::float AS spent
           FROM user_wallet_transactions w
          WHERE w.user_id = $1`,
        [userId]
      ),
      withRefunds
        ? query(
            `SELECT r.id, r.trip_id, t.trip_code, r.paid_paise::bigint::float AS paid_paise,
                    r.charge_paise::bigint::float AS charge_paise, r.refund_paise::bigint::float AS refund_paise,
                    r.status, r.reason, r.failure_reason, r.created_at, r.approved_at
               FROM refunds r LEFT JOIN trips t ON t.trip_id = r.trip_id
              WHERE r.party_type = 'CUSTOMER' AND r.party_id = $1
              ORDER BY r.created_at DESC LIMIT ${FINANCE_LIMIT}`,
            [userId]
          )
        : { rows: [] },
      withPenalties
        ? query(
            `SELECT p.id, p.trip_id, t.trip_code, p.amount_paise::bigint::float AS amount_paise,
                    p.outstanding_paise::bigint::float AS outstanding_paise, p.status, p.reason, p.created_at,
                    SUM(p.outstanding_paise) FILTER (WHERE ${OWED}) OVER ()::float AS total_outstanding_paise
               FROM penalties p LEFT JOIN trips t ON t.trip_id = p.trip_id
              WHERE p.party_type = 'CUSTOMER' AND p.party_id = $1
              ORDER BY p.created_at DESC LIMIT ${FINANCE_LIMIT}`,
            [userId]
          )
        : { rows: [] },
      query(
        `SELECT enabled, threshold_amount::float AS threshold_amount, reload_amount::float AS reload_amount
           FROM wallet_auto_reload_settings WHERE user_id = $1 ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
        [userId]
      ),
    ]);
    const b = balance.rows[0] || {};
    const t = totals.rows[0] || {};
    const penaltyRows = penalties.rows as Record<string, unknown>[];
    return {
      balance: num(b.balance),
      currency: b.currency || 'INR',
      has_unpaid_penalty: !!b.has_unpaid_penalty,
      totals: { topped_up: num(t.topped_up), refunded: num(t.refunded), spent: num(t.spent) },
      transactions: txns.rows,
      pagination: { page, limit, total: t.count || 0 },
      refunds: refunds.rows,
      penalties: penaltyRows.map((p) => {
        const row = { ...p };
        delete row.total_outstanding_paise;
        return row;
      }),
      outstanding_paise: num(penaltyRows[0]?.total_outstanding_paise),
      auto_reload: reload.rows[0] || null,
    };
  },

  async getCoupons(userId: string) {
    const [usages, codes, referredBy, referred, rewards, sent] = await Promise.all([
      query(
        `SELECT cu.id, cu.coupon_id, c.code, c.discount_type, c.discount_value::float AS discount_value,
                COALESCE(cu.discount_applied, 0)::float AS discount_applied, cu.trip_id, t.trip_code, cu.used_at,
                COALESCE(c.is_referral_code, false) AS is_referral_code
           FROM coupon_usages cu
           LEFT JOIN coupons c ON c.id = cu.coupon_id
           LEFT JOIN trips t ON t.trip_id::text = cu.trip_id
          WHERE cu.user_id = $1::text
          ORDER BY cu.used_at DESC NULLS LAST
          LIMIT ${COUPON_LIMIT}`,
        [userId]
      ),
      query(
        `SELECT u.referral_code, COALESCE(u.referral_count, 0)::int AS referral_count,
                (SELECT rc.code FROM referral_codes rc WHERE rc.user_id = $1::text AND rc.is_active
                  ORDER BY rc.created_at DESC LIMIT 1) AS active_code
           FROM users u WHERE u.id = $1::uuid`,
        [userId]
      ),
      query(
        `SELECT rr.id, rr.referrer_user_id AS user_id, x.user_code, ${USER_NAME} AS name, rr.referral_code,
                rr.status, rr.first_ride_date, rr.referee_reward_earned AS reward_earned,
                rr.referee_reward_amount::float AS reward_amount, rr.created_at
           FROM referral_relationships rr
           LEFT JOIN users x ON x.id::text = rr.referrer_user_id
          WHERE rr.referred_user_id = $1::text
          ORDER BY rr.created_at DESC LIMIT 1`,
        [userId]
      ),
      query(
        `SELECT rr.id, rr.referred_user_id AS user_id, x.user_code, ${USER_NAME} AS name, rr.referral_code,
                rr.status, rr.first_ride_date, rr.referrer_reward_earned AS reward_earned,
                rr.referrer_reward_amount::float AS reward_amount, rr.created_at
           FROM referral_relationships rr
           LEFT JOIN users x ON x.id::text = rr.referred_user_id
          WHERE rr.referrer_user_id = $1::text
          ORDER BY rr.created_at DESC LIMIT ${REFERRAL_LIMIT}`,
        [userId]
      ),
      query(
        `SELECT id, reward_type, reward_amount::float AS reward_amount, reward_status, expires_at, credited_at, used_at, created_at
           FROM referral_rewards WHERE user_id = $1::text
          ORDER BY created_at DESC LIMIT ${REFERRAL_LIMIT}`,
        [userId]
      ),
      query(
        `SELECT id, code, discount_type, discount_value::float AS discount_value, is_active, valid_until, notify_sent_at
           FROM coupons
          WHERE $1::text = ANY(notify_specific_user_id::text[])
          ORDER BY COALESCE(notify_sent_at, created_at::timestamptz) DESC LIMIT 20`,
        [userId]
      ),
    ]);
    const c = codes.rows[0] || {};
    const used = usages.rows as { discount_applied: number }[];
    return {
      referral_code: c.active_code || c.referral_code || null,
      referral_count: c.referral_count || 0,
      coupons_used: used.length,
      total_discount: used.reduce((sum, u) => sum + num(u.discount_applied), 0),
      usages: usages.rows,
      referred_by: referredBy.rows[0] || null,
      referred: referred.rows,
      rewards: rewards.rows,
      targeted_coupons: sent.rows,
    };
  },

  async getRatings(userId: string) {
    const [summary, reviews, given, tickets] = await Promise.all([
      query(
        `SELECT
           ROUND(AVG(user_rating)::numeric, 2)::float AS average,
           COUNT(*)::int AS rated_trips,
           COUNT(*) FILTER (WHERE ROUND(user_rating) = 1)::int AS r1,
           COUNT(*) FILTER (WHERE ROUND(user_rating) = 2)::int AS r2,
           COUNT(*) FILTER (WHERE ROUND(user_rating) = 3)::int AS r3,
           COUNT(*) FILTER (WHERE ROUND(user_rating) = 4)::int AS r4,
           COUNT(*) FILTER (WHERE ROUND(user_rating) = 5)::int AS r5
         FROM trips
         WHERE user_id = $1 AND user_rating IS NOT NULL AND user_rating > 0`,
        [userId]
      ),
      query(
        `SELECT t.trip_id, t.trip_code, NULLIF(t.user_rating, 0)::float AS rating, NULLIF(TRIM(t.user_feedback), '') AS feedback,
                t.driver_id, d.t2d_id AS driver_code, ${DRIVER_NAME} AS driver_name,
                COALESCE(t.ended_at, t.updated_at, t.created_at) AS created_at
           FROM trips t
           LEFT JOIN drivers d ON d.id = t.driver_id
          WHERE t.user_id = $1
            AND ((t.user_rating IS NOT NULL AND t.user_rating > 0) OR NULLIF(TRIM(t.user_feedback), '') IS NOT NULL)
          ORDER BY COALESCE(t.ended_at, t.updated_at, t.created_at) DESC
          LIMIT ${REVIEW_LIMIT}`,
        [userId]
      ),
      query(
        `SELECT ROUND(AVG(driver_rating)::numeric, 2)::float AS average, COUNT(*)::int AS count,
                COUNT(*) FILTER (WHERE driver_rating <= 2)::int AS low
           FROM trips WHERE user_id = $1 AND driver_rating IS NOT NULL AND driver_rating > 0`,
        [userId]
      ),
      query(
        `SELECT st.id, st.subject, st.description, st.category, st.status, st.priority, st.created_at, st.resolved_at,
                (SELECT COUNT(*)::int FROM user_support_messages m WHERE m.ticket_id = st.id) AS messages
           FROM user_support_tickets st
          WHERE st.user_id = $1
          ORDER BY st.created_at DESC
          LIMIT ${TICKET_LIMIT}`,
        [userId]
      ),
    ]);
    const s = summary.rows[0] || {};
    const distribution = { '1': s.r1 || 0, '2': s.r2 || 0, '3': s.r3 || 0, '4': s.r4 || 0, '5': s.r5 || 0 };
    const g = given.rows[0] || {};
    return {
      average: numOrNull(s.average),
      rated_trips: s.rated_trips || 0,
      distribution,
      low_rated: distribution['1'] + distribution['2'],
      reviews: reviews.rows,
      given: { average: numOrNull(g.average), count: g.count || 0, low: g.low || 0 },
      tickets: tickets.rows,
    };
  },

  async getSos(userId: string) {
    const withLogs = await hasTable('sos_event_logs');
    const resolution = withLogs
      ? `LEFT JOIN LATERAL (
           SELECT l.note, l.meta FROM sos_event_logs l
            WHERE l.sos_id = s.id AND l.action IN ('RESOLVED', 'CANCELLED')
            ORDER BY l.created_at DESC LIMIT 1
         ) r ON true`
      : `LEFT JOIN LATERAL (SELECT NULL::text AS note, NULL::jsonb AS meta) r ON true`;
    // Who raised it comes from the ids: user_type is filled in inconsistently.
    const result = await query(
      `SELECT s.id, s.status, s.trip_id, t.trip_code, s.created_at, s.resolved_at,
              CASE WHEN s.user_id = $1 THEN 'rider' ELSE 'driver' END AS raised_by,
              t.driver_id, d.t2d_id AS driver_code, ${DRIVER_NAME} AS driver_name,
              COALESCE(NULLIF(to_jsonb(s)->>'reason', ''), r.meta->>'reason') AS resolution_reason,
              COALESCE(NULLIF(to_jsonb(s)->>'resolution_notes', ''), r.note) AS resolution_notes
         FROM sos_events s
         LEFT JOIN trips t ON t.trip_id = s.trip_id
         LEFT JOIN drivers d ON d.id = t.driver_id
         ${resolution}
        WHERE s.user_id = $1 OR t.user_id = $1
        ORDER BY s.created_at DESC
        LIMIT ${SOS_LIMIT}`,
      [userId]
    );
    return result.rows;
  },

  /** Open items for the overview: anything an admin may need to act on. */
  async getOverview(userId: string) {
    const withPenalties = await hasTable('penalties');
    const result = await query(
      `SELECT
         (SELECT COUNT(*)::int FROM user_support_tickets st
           WHERE st.user_id = $1 AND LOWER(COALESCE(st.status, '')) NOT IN (${TICKET_CLOSED})) AS open_tickets,
         (SELECT COUNT(*)::int FROM sos_events s LEFT JOIN trips t ON t.trip_id = s.trip_id
           WHERE (s.user_id = $1 OR t.user_id = $1) AND UPPER(COALESCE(s.status, '')) NOT IN (${SOS_CLOSED})) AS open_sos,
         ${
           withPenalties
             ? `(SELECT COALESCE(SUM(p.outstanding_paise), 0)::float FROM penalties p
                  WHERE p.party_type = 'CUSTOMER' AND p.party_id = $1 AND ${OWED})`
             : '0::float'
         } AS outstanding_paise,
         (SELECT MAX(us.last_active) FROM user_sessions us WHERE us.user_id = $1) AS last_active_at,
         (SELECT COUNT(*)::int FROM user_sessions us WHERE us.user_id = $1 AND us.is_active) AS active_sessions,
         (SELECT jsonb_build_object('status', dr.status::text, 'reason', dr.reason, 'requested_at', dr.requested_at,
                                    'scheduled_deletion_date', dr.scheduled_deletion_date)
            FROM deletion_requests dr WHERE dr.user_id = $1 ORDER BY dr.requested_at DESC NULLS LAST LIMIT 1) AS deletion_request,
         (SELECT COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(u.favourite_places) = 'array' THEN u.favourite_places END), 0)
            FROM users u WHERE u.id = $1) AS favourite_places`,
      [userId]
    );
    const r = result.rows[0] || {};
    return {
      open_tickets: r.open_tickets || 0,
      open_sos: r.open_sos || 0,
      outstanding_paise: num(r.outstanding_paise),
      last_active_at: r.last_active_at || null,
      active_sessions: r.active_sessions || 0,
      deletion_request: r.deletion_request || null,
      favourite_places: r.favourite_places || 0,
    };
  },
};
