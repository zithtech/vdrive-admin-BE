// src/modules/ride-wallet/rideWallet.repository.ts
import crypto from 'crypto';
import { query, pool } from '../../shared/database';

function roundCurrency(amount: any): number {
  const n = Number(amount ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export const RideWalletAdminRepository = {
  async getPlans(includeInactive = true) {
    const sql = includeInactive
      ? `SELECT * FROM ride_recharge_plans ORDER BY display_order ASC, recharge_amount ASC, id ASC`
      : `SELECT * FROM ride_recharge_plans WHERE is_active = true ORDER BY display_order ASC, recharge_amount ASC, id ASC`;
    const res = await query(sql);
    return res.rows;
  },

  async createPlan(data: {
    plan_name: string;
    description?: string | null;
    recharge_amount: number;
    conversion_multiplier?: number;
    ride_value?: number;
    is_active?: boolean;
    display_order?: number;
  }) {
    const rechargeAmount = roundCurrency(data.recharge_amount);
    const multiplier = Number(data.conversion_multiplier || 10);
    const rideValue = roundCurrency(data.ride_value ?? rechargeAmount * multiplier);

    const res = await query(
      `INSERT INTO ride_recharge_plans
       (plan_name, description, recharge_amount, ride_value, conversion_multiplier, is_active, display_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        data.plan_name,
        data.description || null,
        rechargeAmount.toFixed(2),
        rideValue.toFixed(2),
        multiplier.toFixed(2),
        data.is_active ?? true,
        data.display_order ?? 0,
      ]
    );
    return res.rows[0];
  },

  async updatePlan(id: number, patch: any) {
    const existingRes = await query(`SELECT * FROM ride_recharge_plans WHERE id = $1`, [id]);
    const existing = existingRes.rows[0];
    if (!existing) return null;

    const rechargeAmount = roundCurrency(patch.recharge_amount ?? existing.recharge_amount);
    const multiplier = Number(patch.conversion_multiplier ?? existing.conversion_multiplier);
    const rideValue = roundCurrency(
      patch.ride_value !== undefined ? patch.ride_value : rechargeAmount * multiplier
    );

    const res = await query(
      `UPDATE ride_recharge_plans
       SET plan_name = $1,
           description = $2,
           recharge_amount = $3,
           ride_value = $4,
           conversion_multiplier = $5,
           is_active = $6,
           display_order = $7,
           updated_at = NOW()
       WHERE id = $8
       RETURNING *`,
      [
        patch.plan_name ?? existing.plan_name,
        patch.description !== undefined ? patch.description : existing.description,
        rechargeAmount.toFixed(2),
        rideValue.toFixed(2),
        multiplier.toFixed(2),
        patch.is_active ?? existing.is_active,
        patch.display_order ?? existing.display_order,
        id,
      ]
    );
    return res.rows[0];
  },

  async togglePlanStatus(id: number, isActive: boolean) {
    const res = await query(
      `UPDATE ride_recharge_plans SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [isActive, id]
    );
    return res.rows[0] || null;
  },

  async getConfig() {
    const res = await query(`SELECT value FROM system_config WHERE key = 'ride_wallet_config' LIMIT 1`);
    return (
      res.rows[0]?.value || {
        low_balance_threshold: 100,
        min_required_balance: 1,
        default_conversion_multiplier: 10,
        deduction_mode: 'PERCENTAGE',
        commission_percentage: 10,
        flat_ride_charge: 0,
        min_ride_charge: 0,
        max_ride_charge: null,
        use_trip_platform_fee: false,
      }
    );
  },

  async updateConfig(patch: any) {
    const current = await this.getConfig();
    const merged = { ...current, ...patch };
    await query(
      `INSERT INTO system_config (key, value, description, created_at, updated_at)
       VALUES ('ride_wallet_config', $1::jsonb, 'Configuration for T2Drive 10x recharge ride wallet', NOW(), NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1::jsonb, updated_at = NOW()`,
      [JSON.stringify(merged)]
    );
    return merged;
  },

  async getRechargePayments(page = 1, limit = 20, status = 'ALL', search = '') {
    const offset = (page - 1) * limit;
    const conditions: string[] = [];
    const params: any[] = [];

    if (status && status !== 'ALL') {
      params.push(status);
      conditions.push(`p.payment_status = $${params.length}`);
    }
    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      conditions.push(
        `(d.full_name ILIKE $${params.length} OR d.phone_number ILIKE $${params.length} OR d.t2d_id ILIKE $${params.length} OR p.gateway_order_id ILIKE $${params.length} OR COALESCE(p.gateway_payment_id, '') ILIKE $${params.length})`
      );
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const listParams = [...params, limit, offset];

    const [rowsRes, countRes, statsRes] = await Promise.all([
      query(
        `SELECT p.*, rp.plan_name, d.full_name AS driver_name, d.phone_number AS driver_phone, d.t2d_id
         FROM ride_recharge_payments p
         LEFT JOIN ride_recharge_plans rp ON p.recharge_plan_id = rp.id
         LEFT JOIN drivers d ON p.driver_id = d.id
         ${whereSql}
         ORDER BY p.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      ),
      query(
        `SELECT COUNT(*)::int AS total
         FROM ride_recharge_payments p
         LEFT JOIN drivers d ON p.driver_id = d.id
         ${whereSql}`,
        params
      ),
      query(
        `SELECT
           COALESCE(SUM(actual_payment_amount) FILTER (WHERE payment_status = 'PAID'), 0)::numeric(12,2) AS total_actual_collected,
           COALESCE(SUM(ride_value) FILTER (WHERE wallet_credit_status = 'CREDITED'), 0)::numeric(12,2) AS total_ride_value_credited,
           COUNT(*) FILTER (WHERE payment_status = 'PAID')::int AS paid_count,
           COUNT(*) FILTER (WHERE payment_status IN ('CREATED', 'PENDING'))::int AS pending_count,
           COUNT(*) FILTER (WHERE payment_status IN ('FAILED', 'CANCELLED'))::int AS failed_count
         FROM ride_recharge_payments`
      ),
    ]);

    return {
      data: rowsRes.rows,
      total: countRes.rows[0]?.total || 0,
      stats: statsRes.rows[0] || {
        total_actual_collected: 0,
        total_ride_value_credited: 0,
        paid_count: 0,
        pending_count: 0,
        failed_count: 0,
      },
    };
  },

  async getWalletsOverview(
    page = 1,
    limit = 20,
    search = '',
    balanceFilter: 'ALL' | 'LOW' | 'ZERO' | 'SUFFICIENT' = 'ALL'
  ) {
    const cfg = await this.getConfig();
    const lowThreshold = Number(cfg.low_balance_threshold ?? 100);
    const minRequired = Math.max(Number(cfg.min_required_balance ?? 1), 0.01);
    const offset = (page - 1) * limit;

    const conditions: string[] = ['d.is_deleted = false'];
    const filterParams: any[] = [];

    if (search && search.trim()) {
      filterParams.push(`%${search.trim()}%`);
      conditions.push(
        `(COALESCE(d.full_name, '') ILIKE $${filterParams.length} OR COALESCE(d.phone_number, '') ILIKE $${filterParams.length} OR COALESCE(d.email, '') ILIKE $${filterParams.length} OR COALESCE(d.t2d_id, '') ILIKE $${filterParams.length} OR d.id::text ILIKE $${filterParams.length})`
      );
    }

    if (balanceFilter === 'ZERO') {
      conditions.push(`COALESCE(drw.available_balance, 0) <= 0`);
    } else if (balanceFilter === 'LOW') {
      filterParams.push(lowThreshold);
      conditions.push(`COALESCE(drw.available_balance, 0) > 0 AND COALESCE(drw.available_balance, 0) <= $${filterParams.length}`);
    } else if (balanceFilter === 'SUFFICIENT') {
      filterParams.push(minRequired);
      conditions.push(`COALESCE(drw.available_balance, 0) >= $${filterParams.length}`);
    }

    const whereSql = `WHERE ${conditions.join(' AND ')}`;
    const lowIdx = filterParams.length + 1;
    const minIdx = filterParams.length + 2;
    const limitIdx = filterParams.length + 3;
    const offsetIdx = filterParams.length + 4;
    const listParams = [...filterParams, lowThreshold, minRequired, limit, offset];

    const [rowsRes, countRes, kpiRes] = await Promise.all([
      query(
        `SELECT
           d.id AS driver_id,
           d.t2d_id,
           COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS full_name,
           d.phone_number,
           d.email,
           d.status AS driver_status,
           d.onboarding_status,
           d.profile_pic_url,
           COALESCE(drw.available_balance, 0)::numeric(12,2) AS available_balance,
           COALESCE(drw.total_credited, 0)::numeric(12,2) AS total_credited,
           COALESCE(drw.total_deducted, 0)::numeric(12,2) AS total_deducted,
           drw.last_recharge_at,
           (COALESCE(drw.available_balance, 0) <= $${lowIdx}) AS is_low_balance,
           (COALESCE(drw.available_balance, 0) >= $${minIdx} AND COALESCE(drw.available_balance, 0) > 0) AS is_eligible
         FROM drivers d
         LEFT JOIN driver_ride_wallets drw ON d.id = drw.driver_id
         ${whereSql}
         ORDER BY COALESCE(drw.available_balance, 0) DESC, d.created_at DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        listParams
      ),
      query(
        `SELECT COUNT(*)::int AS total
         FROM drivers d
         LEFT JOIN driver_ride_wallets drw ON d.id = drw.driver_id
         ${whereSql}`,
        filterParams
      ),
      query(
        `SELECT
           COUNT(*)::int AS total_drivers,
           COUNT(*) FILTER (WHERE COALESCE(drw.available_balance, 0) >= $2 AND COALESCE(drw.available_balance, 0) > 0)::int AS eligible_drivers_count,
           COUNT(*) FILTER (WHERE COALESCE(drw.available_balance, 0) > 0 AND COALESCE(drw.available_balance, 0) <= $1)::int AS low_balance_drivers_count,
           COUNT(*) FILTER (WHERE COALESCE(drw.available_balance, 0) <= 0)::int AS zero_balance_drivers_count,
           COALESCE(SUM(drw.available_balance), 0)::numeric(12,2) AS total_available_ride_value,
           COALESCE(SUM(drw.total_credited), 0)::numeric(12,2) AS total_ride_value_credited,
           COALESCE(SUM(drw.total_deducted), 0)::numeric(12,2) AS total_ride_value_deducted,
           (SELECT COALESCE(SUM(actual_payment_amount), 0)::numeric(12,2) FROM ride_recharge_payments WHERE payment_status = 'PAID') AS total_actual_cash_collected
         FROM drivers d
         LEFT JOIN driver_ride_wallets drw ON d.id = drw.driver_id
         WHERE d.is_deleted = false`,
        [lowThreshold, minRequired]
      ),
    ]);

    return {
      data: rowsRes.rows,
      total: countRes.rows[0]?.total || 0,
      config: cfg,
      kpis: kpiRes.rows[0],
    };
  },

  async getGlobalTransactions(opts: {
    page?: number;
    limit?: number;
    search?: string;
    type?: string;
    source?: string;
    driverId?: string;
  }) {
    const page = Math.max(Number(opts.page) || 1, 1);
    const limit = Math.min(Math.max(Number(opts.limit) || 20, 1), 100);
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: any[] = [];

    if (opts.type && opts.type !== 'ALL') {
      params.push(opts.type);
      conditions.push(`t.transaction_type = $${params.length}`);
    }
    if (opts.source && opts.source !== 'ALL') {
      params.push(opts.source);
      conditions.push(`t.source = $${params.length}`);
    }
    if (opts.driverId) {
      params.push(opts.driverId);
      conditions.push(`t.driver_id = $${params.length}`);
    }
    if (opts.search && opts.search.trim()) {
      params.push(`%${opts.search.trim()}%`);
      conditions.push(
        `(t.transaction_reference ILIKE $${params.length} OR COALESCE(t.payment_reference, '') ILIKE $${params.length} OR COALESCE(t.description, '') ILIKE $${params.length} OR COALESCE(d.full_name, '') ILIKE $${params.length} OR COALESCE(d.phone_number, '') ILIKE $${params.length} OR COALESCE(d.t2d_id, '') ILIKE $${params.length})`
      );
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const listParams = [...params, limit, offset];

    const [rowsRes, countRes] = await Promise.all([
      query(
        `SELECT t.*,
                COALESCE(t.actual_payment_amount, p.actual_payment_amount) AS actual_payment_amount,
                tr.trip_code,
                COALESCE(d.full_name, TRIM(CONCAT(d.first_name, ' ', d.last_name))) AS driver_name,
                d.phone_number AS driver_phone,
                d.t2d_id
         FROM ride_wallet_transactions t
         LEFT JOIN drivers d ON t.driver_id = d.id
         LEFT JOIN ride_recharge_payments p ON t.recharge_payment_id = p.id
         LEFT JOIN trips tr ON t.ride_id = tr.trip_id
         ${whereSql}
         ORDER BY t.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        listParams
      ),
      query(
        `SELECT COUNT(*)::int AS total
         FROM ride_wallet_transactions t
         LEFT JOIN drivers d ON t.driver_id = d.id
         ${whereSql}`,
        params
      ),
    ]);

    return {
      data: rowsRes.rows,
      total: countRes.rows[0]?.total || 0,
    };
  },

  async getDriverWalletDetails(driverId: string, limit = 50, offset = 0) {
    await query(
      `INSERT INTO driver_ride_wallets (driver_id, available_balance, total_credited, total_deducted)
       VALUES ($1, 0.00, 0.00, 0.00)
       ON CONFLICT (driver_id) DO NOTHING`,
      [driverId]
    );

    const [walletRes, txRes, paymentsRes, cfg] = await Promise.all([
      query(`SELECT * FROM driver_ride_wallets WHERE driver_id = $1 LIMIT 1`, [driverId]),
      query(
        `SELECT t.*, COALESCE(t.actual_payment_amount, p.actual_payment_amount) AS actual_payment_amount
         FROM ride_wallet_transactions t
         LEFT JOIN ride_recharge_payments p ON t.recharge_payment_id = p.id
         WHERE t.driver_id = $1
         ORDER BY t.created_at DESC
         LIMIT $2 OFFSET $3`,
        [driverId, limit, offset]
      ),
      query(
        `SELECT p.*, rp.plan_name
         FROM ride_recharge_payments p
         LEFT JOIN ride_recharge_plans rp ON p.recharge_plan_id = rp.id
         WHERE p.driver_id = $1
         ORDER BY p.created_at DESC
         LIMIT 50`,
        [driverId]
      ),
      this.getConfig(),
    ]);

    return {
      wallet: walletRes.rows[0] || null,
      config: cfg,
      transactions: txRes.rows,
      recharge_payments: paymentsRes.rows,
    };
  },

  async adjustDriverWallet(params: {
    driverId: string;
    adjustmentType: 'CREDIT' | 'DEBIT';
    amount: number;
    reason: string;
    adminId?: string;
    idempotencyKey?: string;
  }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (params.idempotencyKey) {
        const dup = await client.query(
          `SELECT * FROM ride_wallet_transactions WHERE idempotency_key = $1 LIMIT 1`,
          [params.idempotencyKey]
        );
        if (dup.rows.length > 0) {
          const w = await client.query(`SELECT * FROM driver_ride_wallets WHERE driver_id = $1`, [
            params.driverId,
          ]);
          await client.query('COMMIT');
          return { alreadyProcessed: true, wallet: w.rows[0], transaction: dup.rows[0] };
        }
      }

      await client.query(
        `INSERT INTO driver_ride_wallets (driver_id, available_balance, total_credited, total_deducted)
         VALUES ($1, 0.00, 0.00, 0.00)
         ON CONFLICT (driver_id) DO NOTHING`,
        [params.driverId]
      );

      const walletRes = await client.query(
        `SELECT * FROM driver_ride_wallets WHERE driver_id = $1 FOR UPDATE`,
        [params.driverId]
      );
      const wallet = walletRes.rows[0];
      const balBeforePaise = Math.round(Number(wallet.available_balance) * 100);
      const deltaPaise = Math.round(Number(params.amount) * 100);

      let balAfterPaise = balBeforePaise;
      let totalCreditedPaise = Math.round(Number(wallet.total_credited) * 100);
      let totalDeductedPaise = Math.round(Number(wallet.total_deducted) * 100);

      if (params.adjustmentType === 'CREDIT') {
        balAfterPaise = balBeforePaise + deltaPaise;
        totalCreditedPaise += deltaPaise;
      } else {
        if (balBeforePaise < deltaPaise) {
          throw { statusCode: 400, message: 'Insufficient ride wallet balance for debit adjustment' };
        }
        balAfterPaise = balBeforePaise - deltaPaise;
        totalDeductedPaise += deltaPaise;
      }

      const txRef = `RWL-ADJ-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const txRes = await client.query(
        `INSERT INTO ride_wallet_transactions
         (driver_id, wallet_id, transaction_reference, transaction_type, source,
          amount, actual_payment_amount, balance_before, balance_after,
          payment_reference, status, description, idempotency_key, metadata)
         VALUES ($1, $2, $3, 'ADJUSTMENT', 'ADMIN_ADJUSTMENT',
                 $4, NULL, $5, $6,
                 $7, 'COMPLETED', $8, $9, $10)
         RETURNING *`,
        [
          params.driverId,
          wallet.id,
          txRef,
          (deltaPaise / 100).toFixed(2),
          (balBeforePaise / 100).toFixed(2),
          (balAfterPaise / 100).toFixed(2),
          params.adminId || null,
          `${params.adjustmentType} adjustment: ${params.reason}`,
          params.idempotencyKey || null,
          JSON.stringify({
            adjustment_type: params.adjustmentType,
            admin_id: params.adminId || null,
            reason: params.reason,
          }),
        ]
      );

      const updatedWallet = await client.query(
        `UPDATE driver_ride_wallets
         SET available_balance = $1,
             total_credited = $2,
             total_deducted = $3,
             updated_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [
          (balAfterPaise / 100).toFixed(2),
          (totalCreditedPaise / 100).toFixed(2),
          (totalDeductedPaise / 100).toFixed(2),
          wallet.id,
        ]
      );

      await client.query('COMMIT');
      return {
        alreadyProcessed: false,
        wallet: updatedWallet.rows[0],
        transaction: txRes.rows[0],
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  },
};
