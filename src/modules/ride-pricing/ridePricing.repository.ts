import type { PoolClient } from 'pg';
import { pool, query } from '../../shared/database';
import { logger } from '../../shared/logger';
import type {
  LegacyPricingState,
  RidePricingAuditEntry,
  RidePricingConfig,
  RidePricingInput,
} from './ridePricing.model';

/** system_config key holding the on/off switch for the old distance-based pricing. */
export const LEGACY_PRICING_KEY = 'legacy_pricing';

const CONFIG_COLS = `c.id, c.version, c.name, c.hourly_rate_paise, c.pickup_rate_paise_per_min,
  c.pickup_calculation_type, c.day_halt_enabled, c.day_halt_amount_paise, c.day_halt_charge_type,
  c.partial_minute_policy, c.currency, c.status, c.notes, c.effective_from, c.effective_until,
  c.created_by, c.activated_by, c.deactivated_by, c.created_at, c.updated_at`;

type Db = Pick<PoolClient, 'query'>;
const db = (client?: Db): Db => client ?? { query: query as any };

let tablesReady = false;

export const RidePricingRepository = {
  async ensureTables(): Promise<void> {
    if (tablesReady) return;
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS ride_pricing_configs (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          version INT NOT NULL UNIQUE,
          name VARCHAR(120) NOT NULL,
          hourly_rate_paise INT NOT NULL CHECK (hourly_rate_paise > 0),
          pickup_rate_paise_per_min INT NOT NULL CHECK (pickup_rate_paise_per_min >= 0),
          pickup_calculation_type VARCHAR(20) NOT NULL DEFAULT 'estimated'
            CHECK (pickup_calculation_type IN ('estimated')),
          day_halt_enabled BOOLEAN NOT NULL DEFAULT TRUE,
          day_halt_amount_paise INT NOT NULL DEFAULT 0 CHECK (day_halt_amount_paise >= 0),
          day_halt_charge_type VARCHAR(20) NOT NULL DEFAULT 'per_event'
            CHECK (day_halt_charge_type IN ('per_event')),
          partial_minute_policy VARCHAR(20) NOT NULL DEFAULT 'exact'
            CHECK (partial_minute_policy IN ('exact')),
          currency CHAR(3) NOT NULL DEFAULT 'INR',
          status VARCHAR(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),
          notes TEXT,
          effective_from TIMESTAMPTZ,
          effective_until TIMESTAMPTZ,
          created_by UUID,
          activated_by UUID,
          deactivated_by UUID,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        -- At most one live version at any time
        CREATE UNIQUE INDEX IF NOT EXISTS uq_ride_pricing_one_active
          ON ride_pricing_configs ((TRUE)) WHERE status = 'ACTIVE';

        CREATE TABLE IF NOT EXISTS ride_pricing_audit (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          config_id UUID,
          action VARCHAR(40) NOT NULL,
          actor_id UUID,
          before JSONB,
          after JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ride_pricing_audit_config ON ride_pricing_audit(config_id, created_at DESC);
      `);
      tablesReady = true;
    } catch (err: any) {
      logger.error(`❌ ride pricing table setup failed: ${err.message}`);
      throw err;
    }
  },

  /** Runs fn in one transaction, serialised against other pricing changes. */
  async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    await this.ensureTables();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('ride_pricing_configs'))`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async list(page: number, limit: number): Promise<{ data: RidePricingConfig[]; total: number }> {
    await this.ensureTables();
    const offset = (page - 1) * limit;
    const [rows, count] = await Promise.all([
      query(
        `SELECT ${CONFIG_COLS}, a.name AS created_by_name
           FROM ride_pricing_configs c
           LEFT JOIN admin_users a ON a.id = c.created_by
          ORDER BY c.version DESC
          LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      query(`SELECT COUNT(*)::int AS total FROM ride_pricing_configs`),
    ]);
    return { data: rows.rows, total: count.rows[0].total };
  },

  async findById(id: string, client?: Db, forUpdate = false): Promise<RidePricingConfig | null> {
    await this.ensureTables();
    const res = await db(client).query(
      `SELECT ${CONFIG_COLS}, a.name AS created_by_name
         FROM ride_pricing_configs c
         LEFT JOIN admin_users a ON a.id = c.created_by
        WHERE c.id = $1 ${forUpdate ? 'FOR UPDATE OF c' : ''}`,
      [id]
    );
    return res.rows[0] || null;
  },

  async findActive(client?: Db): Promise<RidePricingConfig | null> {
    await this.ensureTables();
    const res = await db(client).query(
      `SELECT ${CONFIG_COLS}, a.name AS created_by_name
         FROM ride_pricing_configs c
         LEFT JOIN admin_users a ON a.id = c.created_by
        WHERE c.status = 'ACTIVE' LIMIT 1`
    );
    return res.rows[0] || null;
  },

  /** The version that was live most recently (what "switch back to new pricing" restores). */
  async findLastLive(client?: Db): Promise<RidePricingConfig | null> {
    await this.ensureTables();
    const res = await db(client).query(
      `SELECT ${CONFIG_COLS}, a.name AS created_by_name
         FROM ride_pricing_configs c
         LEFT JOIN admin_users a ON a.id = c.created_by
        WHERE c.status = 'INACTIVE' AND c.effective_from IS NOT NULL
        ORDER BY c.effective_until DESC NULLS LAST, c.version DESC
        LIMIT 1`
    );
    return res.rows[0] || null;
  },

  async insertDraft(input: RidePricingInput, actorId: string | null, client: Db): Promise<RidePricingConfig> {
    const res = await client.query(
      `INSERT INTO ride_pricing_configs
         (version, name, hourly_rate_paise, pickup_rate_paise_per_min, day_halt_enabled,
          day_halt_amount_paise, notes, created_by)
       VALUES ((SELECT COALESCE(MAX(version), 0) + 1 FROM ride_pricing_configs), $1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        input.name,
        input.hourly_rate_paise,
        input.pickup_rate_paise_per_min,
        input.day_halt_enabled,
        input.day_halt_amount_paise,
        input.notes ?? null,
        actorId,
      ]
    );
    return (await this.findById(res.rows[0].id, client)) as RidePricingConfig;
  },

  async updateDraft(id: string, patch: Partial<RidePricingInput>, client: Db): Promise<RidePricingConfig> {
    const allowed: (keyof RidePricingInput)[] = [
      'name',
      'hourly_rate_paise',
      'pickup_rate_paise_per_min',
      'day_halt_enabled',
      'day_halt_amount_paise',
      'notes',
    ];
    const sets: string[] = [];
    const params: any[] = [];
    for (const key of allowed) {
      if (patch[key] !== undefined) {
        params.push(patch[key]);
        sets.push(`${key} = $${params.length}`);
      }
    }
    if (sets.length) {
      params.push(id);
      await client.query(
        `UPDATE ride_pricing_configs SET ${sets.join(', ')}, updated_at = NOW()
          WHERE id = $${params.length} AND status = 'DRAFT'`,
        params
      );
    }
    return (await this.findById(id, client)) as RidePricingConfig;
  },

  async deleteDraft(id: string, client: Db): Promise<void> {
    await client.query(`DELETE FROM ride_pricing_configs WHERE id = $1 AND status = 'DRAFT'`, [id]);
  },

  async setActive(id: string, actorId: string | null, client: Db): Promise<void> {
    await client.query(
      `UPDATE ride_pricing_configs
          SET status = 'ACTIVE', effective_from = NOW(), effective_until = NULL,
              activated_by = $2, deactivated_by = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id, actorId]
    );
  },

  async setInactive(id: string, actorId: string | null, client: Db): Promise<void> {
    await client.query(
      `UPDATE ride_pricing_configs
          SET status = 'INACTIVE', effective_until = NOW(), deactivated_by = $2, updated_at = NOW()
        WHERE id = $1`,
      [id, actorId]
    );
  },

  async getLegacyState(client?: Db): Promise<LegacyPricingState> {
    const res = await db(client).query(`SELECT value FROM system_config WHERE key = $1 LIMIT 1`, [
      LEGACY_PRICING_KEY,
    ]);
    const v = res.rows[0]?.value;
    // No row yet means the old pricing is still the live system.
    return {
      enabled: v?.enabled !== false,
      updated_at: v?.updated_at ?? null,
      updated_by: v?.updated_by ?? null,
    };
  },

  async setLegacyEnabled(enabled: boolean, actorId: string | null, client: Db): Promise<void> {
    const value = { enabled, updated_at: new Date().toISOString(), updated_by: actorId };
    await client.query(
      `INSERT INTO system_config (key, value, description, created_at, updated_at)
       VALUES ($1, $2::jsonb, 'Old distance-based pricing switch. Off once a time-based pricing version is active.', NOW(), NOW())
       ON CONFLICT (key) DO UPDATE SET value = $2::jsonb, updated_at = NOW()`,
      [LEGACY_PRICING_KEY, JSON.stringify(value)]
    );
  },

  async countLegacyRules(): Promise<number> {
    const res = await query(`SELECT COUNT(*)::int AS total FROM price_and_fare_rules`);
    return res.rows[0].total;
  },

  async addAudit(
    entry: { config_id: string | null; action: string; actor_id: string | null; before?: any; after?: any },
    client: Db
  ): Promise<void> {
    await client.query(
      `INSERT INTO ride_pricing_audit (config_id, action, actor_id, before, after)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)`,
      [
        entry.config_id,
        entry.action,
        entry.actor_id,
        entry.before === undefined ? null : JSON.stringify(entry.before),
        entry.after === undefined ? null : JSON.stringify(entry.after),
      ]
    );
  },

  async listAudit(limit: number, configId?: string): Promise<RidePricingAuditEntry[]> {
    await this.ensureTables();
    const params: any[] = [limit];
    let where = '';
    if (configId) {
      params.push(configId);
      where = `WHERE l.config_id = $2`;
    }
    const res = await query(
      `SELECT l.*, a.name AS actor_name
         FROM ride_pricing_audit l
         LEFT JOIN admin_users a ON a.id = l.actor_id
         ${where}
        ORDER BY l.created_at DESC
        LIMIT $1`,
      params
    );
    return res.rows;
  },
};
