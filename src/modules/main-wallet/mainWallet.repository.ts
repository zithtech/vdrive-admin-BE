// src/modules/main-wallet/mainWallet.repository.ts
import { query } from '../../shared/database';

/**
 * The driver's MAIN (cash) wallet: driver_wallets + driver_wallet_transactions.
 * Kept strictly separate from the 10x Ride wallet (driver_ride_wallets / ride_wallet_transactions)
 * and from recharge plans. Read-only here: money moves only through the booking API.
 */
export type BalanceFilter = 'ALL' | 'POSITIVE' | 'ZERO';
export type Direction = 'ALL' | 'CREDIT' | 'DEBIT';

const driverSearch = (idx: number) =>
  `(COALESCE(d.full_name, '') ILIKE $${idx} OR COALESCE(d.phone_number, '') ILIKE $${idx} OR COALESCE(d.email, '') ILIKE $${idx} OR COALESCE(d.t2d_id, '') ILIKE $${idx} OR d.id::text ILIKE $${idx})`;

export const MainWalletRepository = {
  async getWallets(opts: { page: number; limit: number; search?: string; balance?: BalanceFilter }) {
    const offset = (opts.page - 1) * opts.limit;
    const conditions = ['d.is_deleted = false'];
    const params: unknown[] = [];
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      conditions.push(driverSearch(params.length));
    }
    if (opts.balance === 'POSITIVE') conditions.push('COALESCE(w.balance, 0) > 0');
    if (opts.balance === 'ZERO') conditions.push('COALESCE(w.balance, 0) <= 0');
    const where = `WHERE ${conditions.join(' AND ')}`;

    const [rows, count, kpis] = await Promise.all([
      query(
        `SELECT d.id AS driver_id,
                d.t2d_id,
                COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS full_name,
                d.phone_number,
                d.profile_pic_url,
                d.status AS driver_status,
                COALESCE(w.balance, 0)::numeric(12,2) AS balance,
                w.updated_at AS last_activity_at,
                (SELECT COUNT(*)::int FROM driver_wallet_transactions t WHERE t.driver_id = d.id) AS transaction_count
           FROM drivers d
           LEFT JOIN driver_wallets w ON w.driver_id = d.id
           ${where}
          ORDER BY COALESCE(w.balance, 0) DESC, w.updated_at DESC NULLS LAST, d.created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, opts.limit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total FROM drivers d LEFT JOIN driver_wallets w ON w.driver_id = d.id ${where}`, params),
      query(
        `SELECT
           COALESCE(SUM(w.balance), 0)::numeric(12,2) AS total_balance,
           COUNT(*) FILTER (WHERE w.balance > 0)::int AS wallets_with_balance,
           COUNT(w.driver_id)::int AS wallets_opened,
           (SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM driver_wallet_transactions
             WHERE amount > 0 AND created_at >= date_trunc('day', NOW())) AS credited_today,
           (SELECT COALESCE(-SUM(amount), 0)::numeric(12,2) FROM driver_wallet_transactions
             WHERE amount < 0 AND created_at >= date_trunc('day', NOW())) AS debited_today,
           (SELECT COALESCE(SUM(amount), 0)::numeric(12,2) FROM driver_wallet_transactions
             WHERE transaction_type = 'ADMIN_CREDIT' AND created_at >= date_trunc('month', NOW())) AS admin_added_this_month
         FROM drivers d
         LEFT JOIN driver_wallets w ON w.driver_id = d.id
         WHERE d.is_deleted = false`
      ),
    ]);
    return { data: rows.rows, total: count.rows[0]?.total ?? 0, kpis: kpis.rows[0] };
  },

  /** One driver's main wallet: balance, totals, recent history and admin adjustments. */
  async getDriverWallet(driverId: string, limit = 50) {
    const [driver, totals, tx, adjustments] = await Promise.all([
      query(
        `SELECT d.id AS driver_id, d.t2d_id,
                COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS full_name,
                d.phone_number, d.email, d.profile_pic_url, d.status AS driver_status,
                COALESCE(w.balance, 0)::numeric(12,2) AS balance, w.updated_at AS last_activity_at
           FROM drivers d LEFT JOIN driver_wallets w ON w.driver_id = d.id
          WHERE d.id = $1 AND d.is_deleted = false`,
        [driverId]
      ),
      query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0)::numeric(12,2) AS total_added,
                COALESCE(-SUM(amount) FILTER (WHERE amount < 0), 0)::numeric(12,2) AS total_spent,
                COALESCE(SUM(amount) FILTER (WHERE transaction_type = 'ADMIN_CREDIT'), 0)::numeric(12,2) AS admin_added,
                COALESCE(-SUM(amount) FILTER (WHERE transaction_type = 'ADMIN_DEBIT'), 0)::numeric(12,2) AS admin_deducted,
                COUNT(*)::int AS transaction_count
           FROM driver_wallet_transactions WHERE driver_id = $1`,
        [driverId]
      ),
      query(
        `SELECT id, driver_id, amount::numeric(12,2) AS amount, transaction_type, description, reference_id, created_at
           FROM driver_wallet_transactions WHERE driver_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [driverId, limit]
      ),
      this.listAdjustments({ page: 1, limit, driverId }),
    ]);
    if (!driver.rows[0]) return null;
    return {
      driver: driver.rows[0],
      totals: totals.rows[0],
      transactions: tx.rows,
      adjustments: adjustments.data,
      adjustments_available: adjustments.available,
    };
  },

  /**
   * Admin credit/debit audit trail. `available` is false until the booking API migration
   * (main_wallet_adjustments) has been run, so the page can say so instead of erroring.
   */
  async listAdjustments(opts: { page: number; limit: number; search?: string; type?: 'ALL' | 'CREDIT' | 'DEBIT'; driverId?: string }) {
    const offset = (opts.page - 1) * opts.limit;
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.type && opts.type !== 'ALL') {
      params.push(opts.type);
      conditions.push(`a.adjustment_type = $${params.length}`);
    }
    if (opts.driverId) {
      params.push(opts.driverId);
      conditions.push(`a.driver_id = $${params.length}`);
    }
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      const i = params.length;
      conditions.push(`(a.note ILIKE $${i} OR a.reference_id ILIKE $${i} OR COALESCE(au.name, '') ILIKE $${i} OR ${driverSearch(i)})`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const from = `FROM main_wallet_adjustments a
                  LEFT JOIN drivers d ON d.id = a.driver_id
                  LEFT JOIN admin_users au ON au.id = a.admin_id`;
    try {
      const [rows, count] = await Promise.all([
        query(
          `SELECT a.*, a.amount::numeric(12,2) AS amount,
                  COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS driver_name,
                  d.t2d_id, d.phone_number AS driver_phone, au.name AS admin_name
             ${from} ${where}
            ORDER BY a.created_at DESC
            LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, opts.limit, offset]
        ),
        query(`SELECT COUNT(*)::int AS total ${from} ${where}`, params),
      ]);
      return { data: rows.rows, total: count.rows[0]?.total ?? 0, available: true };
    } catch (err: any) {
      if (err?.code === '42P01') return { data: [], total: 0, available: false }; // table not created yet
      throw err;
    }
  },

  async getTransactions(opts: {
    page: number;
    limit: number;
    search?: string;
    type?: string;
    direction?: Direction;
    driverId?: string;
  }) {
    const offset = (opts.page - 1) * opts.limit;
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (opts.type && opts.type !== 'ALL') {
      params.push(opts.type);
      conditions.push(`t.transaction_type = $${params.length}`);
    }
    if (opts.direction === 'CREDIT') conditions.push('t.amount > 0');
    if (opts.direction === 'DEBIT') conditions.push('t.amount < 0');
    if (opts.driverId) {
      params.push(opts.driverId);
      conditions.push(`t.driver_id = $${params.length}`);
    }
    if (opts.search?.trim()) {
      params.push(`%${opts.search.trim()}%`);
      const i = params.length;
      conditions.push(`(COALESCE(t.description, '') ILIKE $${i} OR COALESCE(t.reference_id, '') ILIKE $${i} OR ${driverSearch(i)})`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const [rows, count, types] = await Promise.all([
      query(
        `SELECT t.id, t.driver_id, t.amount::numeric(12,2) AS amount, t.transaction_type, t.description, t.reference_id, t.created_at,
                COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS driver_name,
                d.phone_number AS driver_phone,
                d.t2d_id
           FROM driver_wallet_transactions t
           LEFT JOIN drivers d ON d.id = t.driver_id
           ${where}
          ORDER BY t.created_at DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, opts.limit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total FROM driver_wallet_transactions t LEFT JOIN drivers d ON d.id = t.driver_id ${where}`, params),
      query(`SELECT DISTINCT transaction_type FROM driver_wallet_transactions WHERE transaction_type IS NOT NULL ORDER BY 1`),
    ]);
    return {
      data: rows.rows,
      total: count.rows[0]?.total ?? 0,
      types: types.rows.map((r: { transaction_type: string }) => r.transaction_type),
    };
  },
};
