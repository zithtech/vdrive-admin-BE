/*
 * The activity log against a real Postgres: the admin_audit_logs columns added by
 * 20261226000001_admin_activity_log.sql, the insert, list filters (module, finance rows with no
 * module, IST dates, search, sensitive, admin), filter options, CSV rows, and the snapshot SQL.
 *
 * It creates tables and inserts rows, so it runs ONLY against a local throwaway database:
 *
 *   docker run -d --rm --name vd-it-pg -e POSTGRES_PASSWORD=it -e POSTGRES_DB=vd_test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   ACTIVITY_PG_IT=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_PASSWORD=it DB_NAME=vd_test PGSSLMODE=disable \
 *     npx jest src/__tests__/integration/activityLog.pg.test.ts
 *   docker stop vd-it-pg
 *
 * Without ACTIVITY_PG_IT=1, a local host and "test" in the database name, it is skipped.
 */
import { connectDatabase, query } from '../../shared/database';
import { ActivityRepository } from '../../modules/activity-log/activity.repository';
import { loadSnapshots } from '../../modules/activity-log/activity.snapshots';

const SAFE =
  process.env.ACTIVITY_PG_IT === '1' &&
  ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.DB_HOST)) &&
  /test/i.test(String(process.env.DB_NAME));

const suite = SAFE
  ? describe
  : (name: string) =>
      describe(name, () => {
        it('skipped: needs ACTIVITY_PG_IT=1 and a local *test* database (see the top of this file)', () => undefined);
      });

const ADMIN = '0000ac71-0000-4000-8000-000000000001';
const OTHER = '0000ac71-0000-4000-8000-000000000002';
const ROLE = '0000ac71-0000-4000-8000-000000000003';
const DRIVER = '0000ac71-0000-4000-8000-000000000004';

// Same DDL as the booking API's finance migration (table + append-only trigger) and the new migration.
const SCHEMA = `
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE TABLE IF NOT EXISTS roles (id uuid PRIMARY KEY, name text, description text, role_type text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS permissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), module text, action text);
  CREATE TABLE IF NOT EXISTS role_permissions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), role_id uuid, permission_id uuid);
  CREATE TABLE IF NOT EXISTS admin_users (id uuid PRIMARY KEY, name text, email text, contact text, role text, role_id uuid, is_deleted boolean DEFAULT false, password text);
  -- Other integration tests share this table: create their columns too, then add ours either way.
  CREATE TABLE IF NOT EXISTS drivers (id uuid PRIMARY KEY, t2d_id varchar, full_name text, status text, onboarding_status text,
    rating numeric DEFAULT 0, is_deleted boolean DEFAULT false, created_at timestamp DEFAULT now());
  ALTER TABLE drivers ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text,
    ADD COLUMN IF NOT EXISTS phone_number text, ADD COLUMN IF NOT EXISTS alternate_contact text, ADD COLUMN IF NOT EXISTS email text,
    ADD COLUMN IF NOT EXISTS gender text, ADD COLUMN IF NOT EXISTS date_of_birth date, ADD COLUMN IF NOT EXISTS address jsonb,
    ADD COLUMN IF NOT EXISTS language text, ADD COLUMN IF NOT EXISTS status_reason text, ADD COLUMN IF NOT EXISTS kyc_status text,
    ADD COLUMN IF NOT EXISTS subscription_eligibility jsonb, ADD COLUMN IF NOT EXISTS is_trip_verified boolean,
    ADD COLUMN IF NOT EXISTS has_unpaid_penalty boolean, ADD COLUMN IF NOT EXISTS password text, ADD COLUMN IF NOT EXISTS wallet_pin text;
  CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_id uuid, action varchar(60) NOT NULL, entity_type varchar(40) NOT NULL,
    entity_id varchar(64), before_state jsonb, after_state jsonb, reason text, ip_address inet, user_agent text,
    created_at timestamptz NOT NULL DEFAULT now());
  CREATE OR REPLACE FUNCTION finance_refuse_change() RETURNS trigger AS $$
  BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END; $$ LANGUAGE plpgsql;
  DROP TRIGGER IF EXISTS trg_admin_audit_append_only ON admin_audit_logs;
  CREATE TRIGGER trg_admin_audit_append_only BEFORE UPDATE OR DELETE ON admin_audit_logs FOR EACH ROW EXECUTE FUNCTION finance_refuse_change();

  ALTER TABLE admin_audit_logs
    ADD COLUMN IF NOT EXISTS module VARCHAR(40), ADD COLUMN IF NOT EXISTS summary TEXT, ADD COLUMN IF NOT EXISTS entity_label TEXT,
    ADD COLUMN IF NOT EXISTS admin_name VARCHAR(255), ADD COLUMN IF NOT EXISTS metadata JSONB;
  CREATE INDEX IF NOT EXISTS idx_admin_audit_module ON admin_audit_logs (module, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_admin_audit_action ON admin_audit_logs (action, created_at DESC);
`;

suite('activity log (Postgres)', () => {
  beforeAll(async () => {
    await connectDatabase();
    await query(SCHEMA);
    // The log is append-only, so start from an empty table rather than deleting our rows.
    await query(`ALTER TABLE admin_audit_logs DISABLE TRIGGER trg_admin_audit_append_only`);
    await query(`TRUNCATE admin_audit_logs`);
    await query(`ALTER TABLE admin_audit_logs ENABLE TRIGGER trg_admin_audit_append_only`);
    await query(`DELETE FROM admin_users WHERE id::text LIKE '0000ac71-%'`);
    await query(`DELETE FROM roles WHERE id::text LIKE '0000ac71-%'`);
    await query(`DELETE FROM drivers WHERE id::text LIKE '0000ac71-%'`);
    await query(`DELETE FROM role_permissions WHERE role_id::text LIKE '0000ac71-%'`);
    await query(`DELETE FROM permissions WHERE id::text LIKE '0000ac71-%'`);
    await query(`INSERT INTO roles (id, name, role_type) VALUES ($1, 'Ops', 'customizable')`, [ROLE]);
    await query(`INSERT INTO admin_users (id, name, email, role, role_id) VALUES ($1, 'Asha Admin', 'asha@t2drive.test', 'admin', $3), ($2, 'Bala', 'bala@t2drive.test', 'admin', NULL)`, [ADMIN, OTHER, ROLE]);
    await query(`INSERT INTO permissions (id, module, action) VALUES ('0000ac71-0000-4000-8000-0000000000a1', 'drivers', 'read'),
                   ('0000ac71-0000-4000-8000-0000000000a2', 'drivers', 'update')`);
    await query(`INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE id::text LIKE '0000ac71-%'`, [ROLE]);
    await query(
      `INSERT INTO drivers (id, full_name, phone_number, status, t2d_id, password, wallet_pin) VALUES ($1, 'Ravi Kumar', '+919000000001', 'active', 'T2D0042', 'hash', '1234')`,
      [DRIVER]
    );

    await ActivityRepository.record([
      {
        adminId: ADMIN, action: 'DRIVER_BLOCKED', module: 'drivers', entityType: 'driver', entityId: DRIVER, entityLabel: 'Ravi Kumar (T2D0042)',
        summary: 'Blocked driver Ravi Kumar (T2D0042)', before: { status: 'active' }, after: { status: 'blocked' }, reason: 'Fake documents',
        ip: '::ffff:10.0.0.7', userAgent: 'jest', metadata: { method: 'PATCH', status: 200 },
      },
      {
        adminId: ADMIN, action: 'DOCUMENT_APPROVED', module: 'drivers', entityType: 'driver_document', entityId: 'doc-1',
        entityLabel: 'Driving License · Ravi Kumar', summary: 'Approved document Driving License · Ravi Kumar', metadata: { subjectId: DRIVER },
      },
      { adminId: OTHER, action: 'TAX_UPDATED', module: 'taxes', entityType: 'tax', entityId: '7', entityLabel: 'GST', summary: 'Edited tax GST' },
    ]);
    // A finance row as the booking API writes it: no module, summary, label or admin name.
    await query(`INSERT INTO admin_audit_logs (admin_id, action, entity_type, entity_id, reason, created_at)
                 VALUES ($1, 'REFUND_APPROVED', 'refund', 'rf-1', 'Double charge', NOW() - INTERVAL '3 days')`, [ADMIN]);
  });

  it('stores the admin name at the time, and keeps the log append-only', async () => {
    const r = await query(`SELECT admin_name, host(ip_address) AS ip FROM admin_audit_logs WHERE action = 'DRIVER_BLOCKED'`);
    expect(r.rows[0]).toEqual({ admin_name: 'Asha Admin', ip: '::ffff:10.0.0.7' });
    await expect(query(`UPDATE admin_audit_logs SET reason = 'x'`)).rejects.toThrow(/append-only/);
  });

  it('lists newest first with the admin, role and a summary for finance rows', async () => {
    const { items, pagination } = await ActivityRepository.list({ page: 1, limit: 10 });
    expect(pagination.total).toBe(4);
    expect(items.map((i: any) => i.action)).toEqual(['TAX_UPDATED', 'DOCUMENT_APPROVED', 'DRIVER_BLOCKED', 'REFUND_APPROVED']);
    const blocked: any = items[2];
    expect(blocked).toMatchObject({ admin_name: 'Asha Admin', admin_role: 'Ops', module: 'drivers', sensitive: true, reason: 'Fake documents' });
    expect(blocked.before_state).toEqual({ status: 'active' });
    const refund: any = items[3];
    expect(refund).toMatchObject({ module: 'finance', summary: 'Approved refund refund rf-1', admin_name: 'Asha Admin' });
  });

  it('filters by module (finance included), admin, record, search, sensitive and IST dates', async () => {
    const actions = async (f: object) => (await ActivityRepository.list({ page: 1, limit: 10, ...f })).items.map((i: any) => i.action);
    expect(await actions({ module: 'finance' })).toEqual(['REFUND_APPROVED']);
    expect(await actions({ adminId: OTHER })).toEqual(['TAX_UPDATED']);
    expect(await actions({ entityType: 'driver', entityId: DRIVER })).toEqual(['DRIVER_BLOCKED']);
    expect(await actions({ relatedTo: DRIVER })).toEqual(['DOCUMENT_APPROVED', 'DRIVER_BLOCKED']);
    expect(await actions({ search: 'ravi' })).toEqual(['DOCUMENT_APPROVED', 'DRIVER_BLOCKED']);
    expect(await actions({ search: 'fake doc' })).toEqual(['DRIVER_BLOCKED']);
    expect(await actions({ search: 'bala@' })).toEqual(['TAX_UPDATED']);
    expect(await actions({ search: '100%_' })).toEqual([]);
    expect(await actions({ sensitive: true })).toEqual(['DRIVER_BLOCKED', 'REFUND_APPROVED']);
    const today = (await query(`SELECT to_char(NOW() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d`)).rows[0].d;
    expect(await actions({ from: today, to: today })).toEqual(['TAX_UPDATED', 'DOCUMENT_APPROVED', 'DRIVER_BLOCKED']);
  });

  it('gives filter options and header numbers', async () => {
    const meta = await ActivityRepository.meta();
    expect(meta.modules.map((m: any) => m.value).sort()).toEqual(['drivers', 'finance', 'taxes']);
    expect(meta.actions.find((a: any) => a.value === 'DRIVER_BLOCKED')).toMatchObject({ label: 'Blocked driver', module: 'drivers', sensitive: true });
    expect(meta.admins.map((a: any) => a.name)).toEqual(['Asha Admin', 'Bala']);
    expect(meta.stats).toEqual({ today: 3, admins_today: 2, sensitive_7d: 2, week: 4 });
  });

  it('exports rows with India times', async () => {
    const rows = await ActivityRepository.exportRows({ module: 'drivers', sensitive: true });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'DRIVER_BLOCKED', admin_email: 'asha@t2drive.test', ip: '::ffff:10.0.0.7' });
    expect(rows[0].time_ist).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it('snapshots a driver without secrets, and a role with its permissions', async () => {
    const d = (await loadSnapshots('driver', [DRIVER])).get(DRIVER)!;
    expect(d).toMatchObject({ status: 'active', _label: 'Ravi Kumar (T2D0042)' });
    expect(d).not.toHaveProperty('password');
    expect(d).not.toHaveProperty('wallet_pin');
    const role = (await loadSnapshots('role', [ROLE])).get(ROLE)!;
    expect(role).toMatchObject({ name: 'Ops', permissions: ['drivers.read', 'drivers.update'] });
    const admin = (await loadSnapshots('admin', [ADMIN])).get(ADMIN)!;
    expect(admin).toMatchObject({ role_name: 'Ops' });
    expect(admin).not.toHaveProperty('password');
  });
});
