// src/modules/finance/finance.repository.ts
import { query } from '../../shared/database';

/**
 * Read side of Finance: cancellation penalties, refunds, cancellations, audit.
 * Read-only here: penalties and refunds change only through the booking API
 * (vDrive-User-Driver-API /api/admin/finance), which moves the money.
 * All amounts are integer paise.
 */

export type PartyType = 'CUSTOMER' | 'DRIVER';
type Page = { page: number; limit: number };

const page = (p: Page) => ({ limit: p.limit, offset: (p.page - 1) * p.limit });

/** Person columns for a row with party_type / party_id (aliases p.*). */
const PARTY_JOIN = `
  LEFT JOIN users u   ON x.party_type = 'CUSTOMER' AND u.id = x.party_id
  LEFT JOIN drivers d ON x.party_type = 'DRIVER'   AND d.id = x.party_id`;
const PARTY_COLS = `
  CASE WHEN x.party_type = 'DRIVER'
       THEN COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name)))
       ELSE COALESCE(u.full_name, TRIM(CONCAT(u.first_name, ' ', u.last_name))) END AS party_name,
  CASE WHEN x.party_type = 'DRIVER' THEN d.phone_number ELSE u.phone_number END AS party_phone,
  CASE WHEN x.party_type = 'DRIVER' THEN d.t2d_id ELSE u.user_code END AS party_code`;
const partySearch = (idx: number) =>
  `(COALESCE(u.full_name, '') ILIKE $${idx} OR COALESCE(u.phone_number, '') ILIKE $${idx}
    OR COALESCE(d.full_name, '') ILIKE $${idx} OR COALESCE(d.phone_number, '') ILIKE $${idx}
    OR COALESCE(d.t2d_id, '') ILIKE $${idx} OR COALESCE(u.user_code, '') ILIKE $${idx}
    OR COALESCE(t.trip_code, '') ILIKE $${idx} OR x.party_id::text = $${idx + 1})`;

async function paged(selectSql: string, countSql: string, params: unknown[], p: Page) {
  const { limit, offset } = page(p);
  const [rows, count] = await Promise.all([
    query(`${selectSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
    query(countSql, params),
  ]);
  const total = count.rows[0]?.total ?? 0;
  return { items: rows.rows, total, page: p.page, limit: p.limit, total_pages: Math.ceil(total / p.limit) };
}

export const FinanceRepository = {
  /** Numbers for the Finance overview cards. */
  async summary() {
    const r = await query(`
      SELECT
        (SELECT COALESCE(SUM(outstanding_paise), 0)::bigint FROM penalties
          WHERE party_type = 'CUSTOMER' AND status IN ('APPROVED', 'PARTIALLY_PAID')) AS customer_outstanding_paise,
        (SELECT COALESCE(SUM(outstanding_paise), 0)::bigint FROM penalties
          WHERE party_type = 'DRIVER' AND status IN ('APPROVED', 'PARTIALLY_PAID')) AS driver_outstanding_paise,
        (SELECT COUNT(*)::int FROM penalties WHERE status = 'PENDING_REVIEW') AS penalties_pending_review,
        (SELECT COUNT(*)::int FROM users WHERE has_unpaid_penalty) AS customers_blocked,
        (SELECT COUNT(*)::int FROM drivers WHERE has_unpaid_penalty) AS drivers_blocked,
        (SELECT COUNT(*)::int FROM refunds WHERE status = 'PENDING') AS refunds_pending,
        (SELECT COALESCE(SUM(refund_paise), 0)::bigint FROM refunds WHERE status = 'PENDING') AS refunds_pending_paise,
        (SELECT COALESCE(SUM(refund_paise), 0)::bigint FROM refunds
          WHERE status = 'CREDITED' AND approved_at >= date_trunc('month', NOW())) AS refunded_this_month_paise,
        (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM penalty_settlements
          WHERE source = 'WALLET' AND created_at >= date_trunc('month', NOW())) AS penalties_collected_this_month_paise,
        (SELECT COALESCE(SUM(amount_paise), 0)::bigint FROM penalty_settlements
          WHERE source = 'WAIVER' AND created_at >= date_trunc('month', NOW())) AS penalties_waived_this_month_paise,
        (SELECT COALESCE(SUM(compensation_paise), 0)::bigint FROM penalties
          WHERE compensation_status = 'CREDITED' AND updated_at >= date_trunc('month', NOW())) AS driver_compensation_this_month_paise,
        (SELECT COUNT(*)::int FROM ride_cancellations WHERE created_at >= date_trunc('day', NOW())) AS cancellations_today
    `);
    return r.rows[0];
  },

  async listPenalties(opts: Page & { status?: string; partyType?: PartyType; search?: string; partyId?: string }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status && opts.status !== 'ALL') {
      if (opts.status === 'OUTSTANDING') where.push(`x.status IN ('APPROVED', 'PARTIALLY_PAID')`);
      else {
        params.push(opts.status);
        where.push(`x.status = $${params.length}`);
      }
    }
    if (opts.partyType) {
      params.push(opts.partyType);
      where.push(`x.party_type = $${params.length}`);
    }
    if (opts.partyId) {
      params.push(opts.partyId);
      where.push(`x.party_id = $${params.length}`);
    }
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`, opts.search.trim());
      where.push(partySearch(params.length - 1));
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const from = `FROM penalties x ${PARTY_JOIN} LEFT JOIN trips t ON t.trip_id = x.trip_id
                  LEFT JOIN ride_cancellations c ON c.id = x.cancellation_id ${w}`;
    return paged(
      `SELECT x.id, x.party_type, x.party_id, ${PARTY_COLS}, x.trip_id, t.trip_code, x.reason,
              x.amount_paise, x.outstanding_paise, x.status, x.compensation_driver_id, x.compensation_paise,
              x.compensation_status, x.reviewed_at, x.review_note, x.created_at,
              c.stage, c.cancelled_by, c.cancel_reason
         ${from} ORDER BY (x.status = 'PENDING_REVIEW') DESC, x.created_at DESC`,
      `SELECT COUNT(*)::int AS total ${from}`,
      params,
      opts
    );
  },

  /** One penalty with its cancellation, every settlement, and its audit trail. */
  async getPenalty(id: string) {
    const p = await query(
      `SELECT x.*, ${PARTY_COLS}, t.trip_code, a.name AS reviewed_by_name
         FROM penalties x ${PARTY_JOIN}
         LEFT JOIN trips t ON t.trip_id = x.trip_id
         LEFT JOIN admin_users a ON a.id = x.reviewed_by
        WHERE x.id = $1`,
      [id]
    );
    if (!p.rows[0]) return null;
    const [cancellation, settlements, audit] = await Promise.all([
      query(`SELECT * FROM ride_cancellations WHERE id = $1`, [p.rows[0].cancellation_id]),
      query(
        `SELECT s.*, a.name AS admin_name FROM penalty_settlements s LEFT JOIN admin_users a ON a.id = s.admin_id
          WHERE s.penalty_id = $1 ORDER BY s.created_at`,
        [id]
      ),
      this.auditFor('penalty', id),
    ]);
    return { ...p.rows[0], cancellation: cancellation.rows[0] || null, settlements: settlements.rows, audit };
  },

  async listRefunds(opts: Page & { status?: string; partyType?: PartyType; search?: string; partyId?: string }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status && opts.status !== 'ALL') {
      params.push(opts.status);
      where.push(`x.status = $${params.length}`);
    }
    if (opts.partyType) {
      params.push(opts.partyType);
      where.push(`x.party_type = $${params.length}`);
    }
    if (opts.partyId) {
      params.push(opts.partyId);
      where.push(`x.party_id = $${params.length}`);
    }
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`, opts.search.trim());
      where.push(partySearch(params.length - 1));
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const from = `FROM refunds x ${PARTY_JOIN} LEFT JOIN trips t ON t.trip_id = x.trip_id
                  LEFT JOIN admin_users a ON a.id = x.approved_by ${w}`;
    return paged(
      `SELECT x.id, x.party_type, x.party_id, ${PARTY_COLS}, x.trip_id, t.trip_code, x.cancellation_id,
              x.paid_paise, x.charge_paise, x.refund_paise, x.reason, x.status, x.failure_reason,
              x.wallet_txn_id, x.approved_at, a.name AS approved_by_name, x.created_at
         ${from} ORDER BY (x.status = 'PENDING') DESC, x.created_at DESC`,
      `SELECT COUNT(*)::int AS total ${from}`,
      params,
      opts
    );
  },

  async getRefund(id: string) {
    const r = await query(
      `SELECT x.*, ${PARTY_COLS}, t.trip_code, t.payment_status AS trip_payment_status, t.paid_amount AS trip_paid_amount,
              a.name AS approved_by_name
         FROM refunds x ${PARTY_JOIN}
         LEFT JOIN trips t ON t.trip_id = x.trip_id
         LEFT JOIN admin_users a ON a.id = x.approved_by
        WHERE x.id = $1`,
      [id]
    );
    if (!r.rows[0]) return null;
    return { ...r.rows[0], audit: await this.auditFor('refund', id) };
  },

  async listCancellations(
    opts: Page & { decision?: string; stage?: string; cancelledBy?: string; search?: string; from?: string; to?: string }
  ) {
    const where: string[] = [];
    const params: unknown[] = [];
    const eq = (col: string, v?: string) => {
      if (v && v !== 'ALL') {
        params.push(v);
        where.push(`${col} = $${params.length}`);
      }
    };
    eq('c.decision', opts.decision);
    eq('c.stage', opts.stage);
    eq('c.cancelled_by', opts.cancelledBy);
    if (opts.from) {
      params.push(opts.from);
      where.push(`c.created_at >= $${params.length}::date`);
    }
    if (opts.to) {
      params.push(opts.to);
      where.push(`c.created_at < $${params.length}::date + 1`);
    }
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      where.push(`(COALESCE(t.trip_code, '') ILIKE $${params.length} OR COALESCE(u.full_name, '') ILIKE $${params.length}
                  OR COALESCE(d.full_name, '') ILIKE $${params.length})`);
    }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const from = `FROM ride_cancellations c
                  LEFT JOIN trips t ON t.trip_id = c.trip_id
                  LEFT JOIN users u ON u.id = c.user_id
                  LEFT JOIN drivers d ON d.id = c.driver_id
                  LEFT JOIN penalties p ON p.cancellation_id = c.id ${w}`;
    return paged(
      `SELECT c.id, c.trip_id, t.trip_code, c.user_id, COALESCE(u.full_name, TRIM(CONCAT(u.first_name, ' ', u.last_name))) AS customer_name,
              c.driver_id, COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS driver_name,
              c.cancelled_by, c.cancel_reason, c.stage, c.trip_cancelled, c.policy_version, c.fee_party,
              c.computed_fee_paise, c.decision, c.enforcement_mode, c.evaluation, c.created_at,
              p.id AS penalty_id, p.status AS penalty_status
         ${from} ORDER BY c.created_at DESC`,
      `SELECT COUNT(*)::int AS total ${from}`,
      params,
      opts
    );
  },

  async auditFor(entityType: string, entityId: string) {
    const r = await query(
      `SELECT l.id, l.action, l.reason, l.before_state, l.after_state, l.created_at, l.admin_id, a.name AS admin_name
         FROM admin_audit_logs l LEFT JOIN admin_users a ON a.id = l.admin_id
        WHERE l.entity_type = $1 AND l.entity_id = $2 ORDER BY l.created_at`,
      [entityType, entityId]
    );
    return r.rows;
  },

  async listAudit(opts: Page & { entityType?: string; action?: string }) {
    const where: string[] = [`l.entity_type IN ('penalty', 'refund', 'config', 'policy')`];
    const params: unknown[] = [];
    if (opts.entityType && opts.entityType !== 'ALL') {
      params.push(opts.entityType);
      where.push(`l.entity_type = $${params.length}`);
    }
    if (opts.action && opts.action !== 'ALL') {
      params.push(opts.action);
      where.push(`l.action = $${params.length}`);
    }
    const from = `FROM admin_audit_logs l LEFT JOIN admin_users a ON a.id = l.admin_id WHERE ${where.join(' AND ')}`;
    return paged(
      `SELECT l.id, l.action, l.entity_type, l.entity_id, l.reason, l.before_state, l.after_state, l.created_at,
              l.admin_id, a.name AS admin_name
         ${from} ORDER BY l.created_at DESC`,
      `SELECT COUNT(*)::int AS total ${from}`,
      params,
      opts
    );
  },

  /** Find a customer or driver to refund (name, phone, T2D ID / user code, or exact id). */
  async searchPeople(partyType: PartyType, search: string) {
    const like = `%${search.trim()}%`;
    const r =
      partyType === 'DRIVER'
        ? await query(
            `SELECT d.id, COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS name, d.phone_number AS phone,
                    d.t2d_id AS code, COALESCE(w.balance, 0)::numeric(12,2) AS wallet_balance, d.has_unpaid_penalty AS blocked
               FROM drivers d LEFT JOIN driver_wallets w ON w.driver_id = d.id
              WHERE d.is_deleted = false
                AND (COALESCE(d.full_name, '') ILIKE $1 OR COALESCE(d.phone_number, '') ILIKE $1
                     OR COALESCE(d.t2d_id, '') ILIKE $1 OR d.id::text = $2)
              ORDER BY d.full_name NULLS LAST LIMIT 20`,
            [like, search.trim()]
          )
        : await query(
            `SELECT u.id, COALESCE(u.full_name, TRIM(CONCAT(u.first_name, ' ', u.last_name))) AS name, u.phone_number AS phone,
                    u.user_code AS code, COALESCE(w.balance, 0)::numeric(12,2) AS wallet_balance, u.has_unpaid_penalty AS blocked
               FROM users u LEFT JOIN user_wallets w ON w.user_id = u.id
              WHERE (COALESCE(u.full_name, '') ILIKE $1 OR COALESCE(u.phone_number, '') ILIKE $1
                     OR COALESCE(u.user_code, '') ILIKE $1 OR u.id::text = $2)
              ORDER BY u.full_name NULLS LAST LIMIT 20`,
            [like, search.trim()]
          );
    return r.rows;
  },

  /** Recent trips of a person, with what was paid and any live refund, for the refund form. */
  async partyTrips(partyType: PartyType, partyId: string) {
    const col = partyType === 'DRIVER' ? 'driver_id' : 'user_id';
    const r = await query(
      `SELECT t.trip_id, t.trip_code, t.trip_status, t.payment_status, COALESCE(t.paid_amount, 0)::numeric(12,2) AS paid_amount,
              t.created_at, rf.id AS refund_id, rf.status AS refund_status, rf.refund_paise
         FROM trips t
         LEFT JOIN refunds rf ON rf.trip_id = t.trip_id AND rf.party_type = $2 AND rf.party_id = $1
                             AND rf.status NOT IN ('FAILED', 'REJECTED')
        WHERE t.${col} = $1
        ORDER BY t.created_at DESC LIMIT 20`,
      [partyId, partyType]
    );
    return r.rows;
  },

  /** Finance view of one customer or driver, for their profile page. */
  async party(partyType: PartyType, partyId: string) {
    const isDriver = partyType === 'DRIVER';
    const [wallet, flag, owed] = await Promise.all([
      query(
        isDriver
          ? `SELECT COALESCE(balance, 0)::numeric(12,2) AS balance FROM driver_wallets WHERE driver_id = $1`
          : `SELECT COALESCE(balance, 0)::numeric(12,2) AS balance FROM user_wallets WHERE user_id = $1`,
        [partyId]
      ),
      query(`SELECT has_unpaid_penalty FROM ${isDriver ? 'drivers' : 'users'} WHERE id = $1`, [partyId]),
      query(
        `SELECT COALESCE(SUM(outstanding_paise), 0)::bigint AS outstanding_paise, COUNT(*)::int AS open_penalties
           FROM penalties WHERE party_type = $1 AND party_id = $2 AND status IN ('APPROVED', 'PARTIALLY_PAID')`,
        [partyType, partyId]
      ),
    ]);
    if (!flag.rows[0]) return null;
    const first = { page: 1, limit: 20 };
    const [penalties, refunds] = await Promise.all([
      this.listPenalties({ ...first, partyType, partyId }),
      this.listRefunds({ ...first, partyType, partyId }),
    ]);
    return {
      party_type: partyType,
      party_id: partyId,
      wallet_balance_paise: Math.round(Number(wallet.rows[0]?.balance ?? 0) * 100),
      blocked: flag.rows[0].has_unpaid_penalty === true,
      outstanding_paise: Number(owed.rows[0].outstanding_paise),
      open_penalties: owed.rows[0].open_penalties,
      penalties: penalties.items,
      refunds: refunds.items,
    };
  },
};
