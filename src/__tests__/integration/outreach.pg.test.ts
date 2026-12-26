/*
 * Driver outreach against a real Postgres: the 20261226000002_driver_outreach_pipeline.sql migration
 * (run twice, with its backfill), adding and editing leads, status rules, contact logging, owners,
 * bulk actions, the signup check, import and sync.
 *
 * It creates tables and inserts rows, so it runs ONLY against a local throwaway database:
 *
 *   docker run -d --rm --name vd-it-pg -e POSTGRES_PASSWORD=it -e POSTGRES_DB=vd_test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   OUTREACH_PG_IT=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_PASSWORD=it DB_NAME=vd_test PGSSLMODE=disable \
 *     npx jest src/__tests__/integration/outreach.pg.test.ts
 *   docker stop vd-it-pg
 *
 * Without OUTREACH_PG_IT=1, a local host and "test" in the database name, it is skipped.
 */
import fs from 'fs';
import path from 'path';
import { connectDatabase, query } from '../../shared/database';
import { OutreachRepository, OutreachError } from '../../modules/driver-reconciliation/outreach.repository';
import { DriverReconciliationService } from '../../modules/driver-reconciliation/driverReconciliation.service';
import { loadSnapshots } from '../../modules/activity-log/activity.snapshots';

const SAFE =
  process.env.OUTREACH_PG_IT === '1' &&
  ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.DB_HOST)) &&
  /test/i.test(String(process.env.DB_NAME));

const suite = SAFE
  ? describe
  : (name: string) =>
      describe(name, () => {
        it('skipped: needs OUTREACH_PG_IT=1 and a local *test* database (see the top of this file)', () => undefined);
      });

const ADMIN = '0000a7e0-0000-4000-8000-000000000001';
const OTHER = '0000a7e0-0000-4000-8000-000000000002';
const GONE = '0000a7e0-0000-4000-8000-000000000003';
const DRIVER_DONE = '0000a7e0-0000-4000-8000-00000000000d';
const DRIVER_MID = '0000a7e0-0000-4000-8000-00000000000e';
const DRIVER_LATE = '0000a7e0-0000-4000-8000-00000000000f';

// The live tables as they were before the migration (columns, unique phone/mail, checks).
const BASE = `
  CREATE TABLE IF NOT EXISTS admin_users (id uuid PRIMARY KEY, name text, email text, contact text, role text, role_id uuid, is_deleted boolean DEFAULT false, password text);
  CREATE TABLE IF NOT EXISTS drivers (id uuid PRIMARY KEY, t2d_id varchar, full_name text, status text, onboarding_status text,
    rating numeric DEFAULT 0, is_deleted boolean DEFAULT false, created_at timestamp DEFAULT now());
  ALTER TABLE drivers ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text,
    ADD COLUMN IF NOT EXISTS phone_number text, ADD COLUMN IF NOT EXISTS email text, ADD COLUMN IF NOT EXISTS address jsonb,
    ADD COLUMN IF NOT EXISTS kyc_status text, ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
  CREATE TABLE IF NOT EXISTS driver_profiles (driver_id uuid PRIMARY KEY);
  DROP TABLE IF EXISTS driver_outreach_events, driver_reconciliation_rows, driver_reconciliation_uploads CASCADE;
  CREATE TABLE driver_reconciliation_uploads (id serial PRIMARY KEY, admin_id uuid NOT NULL, filename varchar NOT NULL,
    total_rows int NOT NULL, processed_rows int NOT NULL DEFAULT 0, status varchar NOT NULL DEFAULT 'pending',
    created_at timestamptz DEFAULT CURRENT_TIMESTAMP, updated_at timestamptz DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE driver_reconciliation_rows (
    id serial PRIMARY KEY, upload_id int NOT NULL REFERENCES driver_reconciliation_uploads(id) ON DELETE CASCADE,
    driver_name varchar, phone varchar, mail varchar, pincode varchar, dob date, area varchar, street varchar,
    district varchar, state varchar, country varchar, has_account boolean DEFAULT false, is_onboarded boolean DEFAULT false,
    match_confidence int DEFAULT 0 CHECK (match_confidence >= 0 AND match_confidence <= 3), error_message text,
    whatsapp_sent boolean DEFAULT false, created_at timestamptz DEFAULT CURRENT_TIMESTAMP, address text,
    status varchar DEFAULT 'pending', updated_at timestamptz DEFAULT CURRENT_TIMESTAMP, joined_date timestamptz,
    onboarding_status varchar DEFAULT 'NOT_REGISTERED',
    CONSTRAINT driver_reconciliation_rows_phone_unique UNIQUE (phone),
    CONSTRAINT chk_phone_format CHECK (phone IS NULL OR (length(TRIM(BOTH FROM phone)) >= 10 AND phone ~ '^\\d{10,}$')),
    CONSTRAINT chk_email_format CHECK (mail IS NULL OR mail ~ '^\\w+(\\.\\w+)*@\\w+(\\.\\w+)+$'));
  CREATE UNIQUE INDEX idx_driver_email_unique ON driver_reconciliation_rows (mail) WHERE mail IS NOT NULL;
`;

const SIBLING = path.resolve(__dirname, '../../../../vDrive-User-Driver-API/src/database/migrations/20261226000002_driver_outreach_pipeline.sql');
// Copy of the migration for CI, where the booking API repo is not checked out. Kept equal (tested below).
const MIGRATION_COPY = `
ALTER TABLE driver_reconciliation_rows
  ADD COLUMN IF NOT EXISTS outreach_status VARCHAR(30) NOT NULL DEFAULT 'new',
  ADD COLUMN IF NOT EXISTS assigned_to UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS next_follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_contacted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS contact_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS closed_reason TEXT,
  ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS driver_id UUID REFERENCES drivers(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'import';
ALTER TABLE driver_reconciliation_rows ALTER COLUMN upload_id DROP NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_outreach_status') THEN
    ALTER TABLE driver_reconciliation_rows ADD CONSTRAINT chk_outreach_status CHECK (outreach_status IN
      ('new', 'contacted', 'interested', 'follow_up', 'not_reachable', 'not_interested', 'invalid', 'converted'));
  END IF;
END $$;
ALTER TABLE driver_reconciliation_rows DROP CONSTRAINT IF EXISTS chk_email_format;
ALTER TABLE driver_reconciliation_rows ADD CONSTRAINT chk_email_format
  CHECK (mail IS NULL OR mail ~ '^[^[:space:]@]+@[^[:space:]@]+\\.[^[:space:]@]+$');
CREATE INDEX IF NOT EXISTS idx_outreach_status ON driver_reconciliation_rows (outreach_status);
CREATE INDEX IF NOT EXISTS idx_outreach_assigned ON driver_reconciliation_rows (assigned_to);
CREATE INDEX IF NOT EXISTS idx_outreach_follow_up ON driver_reconciliation_rows (next_follow_up_at)
  WHERE next_follow_up_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS driver_outreach_events (
  id BIGSERIAL PRIMARY KEY,
  lead_id INTEGER NOT NULL REFERENCES driver_reconciliation_rows(id) ON DELETE CASCADE,
  admin_id UUID REFERENCES admin_users(id) ON DELETE SET NULL,
  admin_name VARCHAR(255),
  kind VARCHAR(20) NOT NULL,
  outcome VARCHAR(30),
  from_status VARCHAR(30),
  to_status VARCHAR(30),
  body TEXT,
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outreach_events_lead ON driver_outreach_events (lead_id, created_at DESC);
UPDATE driver_reconciliation_rows r
   SET driver_id = d.id
  FROM drivers d
 WHERE r.driver_id IS NULL AND r.phone IS NOT NULL
   AND d.phone_number = r.phone AND d.is_deleted = false;
UPDATE driver_reconciliation_rows
   SET outreach_status = 'converted', status_changed_at = COALESCE(status_changed_at, NOW())
 WHERE outreach_status <> 'converted'
   AND has_account = true
   AND (is_onboarded = true OR UPPER(COALESCE(onboarding_status, '')) IN ('ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'));
`;
/** SQL statements only (comments and blank lines dropped), to compare the copy with the file. */
const statements = (sql: string) =>
  sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, '').trimEnd())
    .filter((l) => l.trim())
    .join('\n');
const MIGRATION = fs.existsSync(SIBLING) ? fs.readFileSync(SIBLING, 'utf8') : MIGRATION_COPY;

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();
const events = async (leadId: number) =>
  (await query('SELECT kind, outcome, from_status, to_status, body, meta, admin_name FROM driver_outreach_events WHERE lead_id = $1 ORDER BY id', [leadId])).rows;
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof OutreachError) return { status: err.status, message: err.message, extra: err.extra };
    throw err;
  }
  throw new Error('expected the call to be refused');
};

suite('driver outreach (Postgres)', () => {
  let legacyLead: number;

  beforeAll(async () => {
    await connectDatabase();
    await query(BASE);
    await query(`DELETE FROM driver_profiles WHERE driver_id::text LIKE '0000a7e0-%'`);
    await query(`DELETE FROM drivers WHERE id::text LIKE '0000a7e0-%'`);
    await query(`DELETE FROM admin_users WHERE id::text LIKE '0000a7e0-%'`);
    await query(`INSERT INTO admin_users (id, name, email) VALUES ($1, 'Asha', 'a@t.in'), ($2, 'Ben', 'b@t.in'), ($3, 'Gone', 'g@t.in')`, [ADMIN, OTHER, GONE]);
    await query(`UPDATE admin_users SET is_deleted = true WHERE id = $1`, [GONE]);
    await query(
      `INSERT INTO drivers (id, t2d_id, first_name, last_name, phone_number, email, status, onboarding_status) VALUES
        ($1, 'T2D-DONE', 'Done', 'Driver', '9000000001', 'done@t.in', 'active', 'ONBOARDING_COMPLETED'),
        ($2, 'T2D-MID', 'Mid', 'Driver', '9000000002', 'mid@t.in', 'pending_verification', 'DOCS_SUBMITTED')`,
      [DRIVER_DONE, DRIVER_MID]
    );
    // A lead imported before the migration, whose driver already finished signup.
    const up = await query(`INSERT INTO driver_reconciliation_uploads (admin_id, filename, total_rows) VALUES ($1, 'old.xlsx', 1) RETURNING id`, [ADMIN]);
    const r = await query(
      `INSERT INTO driver_reconciliation_rows (upload_id, driver_name, phone, has_account, onboarding_status) VALUES ($1, 'Legacy', '9000000001', true, 'ONBOARDING_COMPLETED') RETURNING id`,
      [up.rows[0].id]
    );
    legacyLead = r.rows[0].id;
    await query(MIGRATION);
    await query(MIGRATION); // safe to re-run
  });

  it('keeps the CI copy of the migration equal to the file', () => {
    if (!fs.existsSync(SIBLING)) return;
    expect(statements(MIGRATION_COPY)).toBe(statements(fs.readFileSync(SIBLING, 'utf8')));
  });

  it('backfills: links the driver and marks a finished signup Onboarded', async () => {
    const lead = await OutreachRepository.findLead(legacyLead);
    expect(lead).toMatchObject({ driver_id: DRIVER_DONE, driver_code: 'T2D-DONE', outreach_status: 'converted', stage: 'onboarded', source: 'import' });
  });

  it('accepts ordinary e-mails the old check refused', async () => {
    const lead = await OutreachRepository.create({ phone: '9111111110', mail: 'first-last+x@mail.co.in', driver_name: 'Dash' }, ADMIN);
    expect(lead.mail).toBe('first-last+x@mail.co.in');
  });

  it('adds a lead by hand with a cleaned phone, and refuses a duplicate', async () => {
    const lead = await OutreachRepository.create({ phone: '+91 91111 11111', driver_name: "Ravi O'Neil", state: 'Kerala', assign_to_me: true } as never, ADMIN);
    expect(lead).toMatchObject({ phone: '9111111111', source: 'manual', upload_id: null, outreach_status: 'new', assigned_to: ADMIN, assigned_name: 'Asha', stage: 'not_registered' });
    expect(await events(lead.id)).toEqual([expect.objectContaining({ kind: 'created', admin_name: 'Asha' })]);

    const dup = await refused(OutreachRepository.create({ phone: '9111111111' }, ADMIN));
    expect(dup).toMatchObject({ status: 409, extra: { existingId: lead.id } });
    expect(dup.message).toContain("Ravi O'Neil");
    expect(await refused(OutreachRepository.create({ phone: '12345' }, ADMIN))).toMatchObject({ status: 400 });
  });

  it('links a hand-added lead to an existing driver straight away', async () => {
    const lead = await OutreachRepository.create({ phone: '9000000002', driver_name: 'Mid' }, ADMIN);
    expect(lead).toMatchObject({ driver_id: DRIVER_MID, has_account: true, onboarding_status: 'DOCS_SUBMITTED', stage: 'in_progress', outreach_status: 'new' });
    expect((await events(lead.id)).map((e) => e.kind)).toEqual(['created', 'signup']);
  });

  it('applies the status rules and writes the timeline', async () => {
    const { id } = await OutreachRepository.create({ phone: '9222222222', driver_name: 'Status' }, ADMIN);

    expect(await refused(OutreachRepository.changeStatus(id, { status: 'follow_up' }, ADMIN))).toMatchObject({ status: 400, message: 'Pick when to follow up' });
    expect(await refused(OutreachRepository.changeStatus(id, { status: 'converted' }, ADMIN))).toMatchObject({ status: 400 });

    const when = inAnHour();
    let lead = await OutreachRepository.changeStatus(id, { status: 'follow_up', followUpAt: when, note: 'Call after lunch' }, ADMIN);
    expect(lead.outreach_status).toBe('follow_up');
    expect(new Date(lead.next_follow_up_at).toISOString()).toBe(when);

    lead = await OutreachRepository.changeStatus(id, { status: 'not_interested', reason: 'Has a job' }, OTHER);
    expect(lead).toMatchObject({ outreach_status: 'not_interested', closed_reason: 'Has a job', next_follow_up_at: null });

    expect(await events(id)).toEqual([
      expect.objectContaining({ kind: 'created' }),
      expect.objectContaining({ kind: 'status', from_status: 'new', to_status: 'follow_up', body: 'Call after lunch', meta: { followUpAt: when } }),
      expect.objectContaining({ kind: 'status', from_status: 'follow_up', to_status: 'not_interested', admin_name: 'Ben', meta: { reason: 'Has a job' } }),
    ]);
  });

  it('logs a contact and its status change together, or neither', async () => {
    const { id } = await OutreachRepository.create({ phone: '9333333333' }, ADMIN);

    // A refused status move must not leave a half-logged call behind.
    await refused(OutreachRepository.logContact(id, { channel: 'call', outcome: 'connected', status: 'invalid' }, ADMIN));
    expect(await OutreachRepository.findLead(id)).toMatchObject({ contact_attempts: 0, last_contacted_at: null });
    expect(await refused(OutreachRepository.logContact(id, { channel: 'call', outcome: 'replied' }, ADMIN))).toMatchObject({ status: 400 });

    let lead = await OutreachRepository.logContact(id, { channel: 'call', outcome: 'no_answer', status: 'not_reachable' }, ADMIN);
    expect(lead).toMatchObject({ contact_attempts: 1, outreach_status: 'not_reachable', whatsapp_sent: false });
    expect(lead.last_contacted_at).not.toBeNull();

    lead = await OutreachRepository.logContact(id, { channel: 'whatsapp', outcome: 'message_sent', note: 'Sent the app link' }, ADMIN);
    expect(lead).toMatchObject({ contact_attempts: 2, outreach_status: 'not_reachable', whatsapp_sent: true });

    expect((await events(id)).map((e) => [e.kind, e.outcome ?? e.to_status])).toEqual([
      ['created', null],
      ['call', 'no_answer'],
      ['status', 'not_reachable'],
      ['whatsapp', 'message_sent'],
    ]);
  });

  it('sets and clears the owner, refusing removed admins', async () => {
    const { id } = await OutreachRepository.create({ phone: '9444444444' }, ADMIN);
    expect((await OutreachRepository.assign(id, OTHER, ADMIN)).assigned_name).toBe('Ben');
    expect(await refused(OutreachRepository.assign(id, OTHER, ADMIN))).toMatchObject({ status: 400 });
    expect(await refused(OutreachRepository.assign(id, GONE, ADMIN))).toMatchObject({ status: 400, message: 'That admin does not exist' });
    expect((await OutreachRepository.assign(id, null, ADMIN)).assigned_to).toBeNull();
    const last = (await events(id)).pop();
    expect(last).toMatchObject({ kind: 'assignment', meta: { from: OTHER, fromName: 'Ben', to: null, toName: null } });
  });

  it('edits details, and keeps the phone of a linked lead', async () => {
    const { id } = await OutreachRepository.create({ phone: '9555555555', driver_name: 'Edit' }, ADMIN);
    const lead = await OutreachRepository.update(id, { driver_name: 'Edited', dob: '1990-05-01', pincode: '682001' }, ADMIN);
    expect(lead).toMatchObject({ driver_name: 'Edited', pincode: '682001', dob: '1990-05-01' });
    expect(await refused(OutreachRepository.update(id, { driver_name: 'Edited', dob: '1990-05-01' }, ADMIN))).toMatchObject({ message: 'Nothing to change' });
    expect((await events(id)).pop()).toMatchObject({ kind: 'edited', meta: { fields: ['driver_name', 'pincode', 'dob'] } });

    const linked = (await OutreachRepository.list({ search: '9000000002', limit: 5, offset: 0 }, ADMIN)).leads[0];
    expect(await refused(OutreachRepository.update(linked.id, { phone: '9555555556' }, ADMIN))).toMatchObject({ status: 409 });
    expect(await refused(OutreachRepository.update(id, { phone: '9000000002' }, ADMIN))).toMatchObject({ status: 409 });
  });

  it('finds the driver when they sign up later, and closes the lead when signup is done', async () => {
    const { id } = await OutreachRepository.create({ phone: '9666666666' }, ADMIN);
    await OutreachRepository.changeStatus(id, { status: 'follow_up', followUpAt: inAnHour() }, ADMIN);

    expect(await OutreachRepository.refreshSignup(id, ADMIN)).toMatchObject({ found: false, linked: false });

    await query(`INSERT INTO drivers (id, t2d_id, first_name, phone_number, status, onboarding_status) VALUES ($1, 'T2D-LATE', 'Late', '9666666666', 'pending', 'PHONE_VERIFIED')`, [DRIVER_LATE]);
    let r = await OutreachRepository.refreshSignup(id, ADMIN);
    expect(r).toMatchObject({ found: true, linked: true, converted: false, lead: { stage: 'in_progress', outreach_status: 'follow_up', driver_code: 'T2D-LATE' } });

    await query(`UPDATE drivers SET onboarding_status = 'ONBOARDING_COMPLETED' WHERE id = $1`, [DRIVER_LATE]);
    r = await OutreachRepository.refreshSignup(id, ADMIN);
    expect(r).toMatchObject({ converted: true, lead: { stage: 'onboarded', outreach_status: 'converted', next_follow_up_at: null } });
    expect(await refused(OutreachRepository.changeStatus(id, { status: 'contacted' }, ADMIN))).toMatchObject({ status: 400 });
    expect((await events(id)).slice(-3).map((e) => [e.kind, e.to_status])).toEqual([
      ['signup', null],
      ['signup', null],
      ['status', 'converted'],
    ]);
  });

  it('filters the list and counts tabs without the status filter', async () => {
    const all = await OutreachRepository.list({ limit: 100, offset: 0 }, ADMIN);
    const mine = await OutreachRepository.list({ owner: 'me', limit: 100, offset: 0 }, ADMIN);
    expect(mine.leads.every((l) => l.assigned_to === ADMIN)).toBe(true);
    expect(mine.total).toBeGreaterThan(0);

    const followUps = await OutreachRepository.list({ statuses: ['follow_up'], limit: 100, offset: 0 }, ADMIN);
    expect(followUps.leads.every((l) => l.outreach_status === 'follow_up')).toBe(true);
    expect(followUps.counts).toEqual(all.counts); // tabs ignore the status filter

    const notRegistered = await OutreachRepository.list({ stage: 'not_registered', limit: 100, offset: 0 }, ADMIN);
    expect(notRegistered.leads.every((l) => l.stage === 'not_registered')).toBe(true);
    const search = await OutreachRepository.list({ search: "o'neil", limit: 10, offset: 0 }, ADMIN);
    expect(search.leads.map((l) => l.phone)).toEqual(['9111111111']);
    expect((await OutreachRepository.list({ search: '100%', limit: 10, offset: 0 }, ADMIN)).total).toBe(0);

    const { id } = await OutreachRepository.create({ phone: '9777777777' }, ADMIN);
    await OutreachRepository.changeStatus(id, { status: 'follow_up', followUpAt: inAnHour() }, ADMIN);
    await query(`UPDATE driver_reconciliation_rows SET next_follow_up_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [id]);
    const overdue = await OutreachRepository.list({ followUp: 'overdue', limit: 10, offset: 0 }, ADMIN);
    expect(overdue.leads.map((l) => l.id)).toEqual([id]);
    const sorted = await OutreachRepository.list({ sort: 'follow_up', limit: 1, offset: 0 }, ADMIN);
    expect(sorted.leads[0].id).toBe(id);

    const summary = await OutreachRepository.summary(ADMIN);
    expect(summary).toMatchObject({ total: all.total + 1, overdue: 1 });
    expect(summary.due).toBeGreaterThanOrEqual(1);
    expect(summary.onboarded).toBeGreaterThanOrEqual(2);

    const meta = await OutreachRepository.meta();
    expect(meta.states).toContain('Kerala');
    expect(meta.admins.map((a: { name: string }) => a.name)).toEqual(expect.arrayContaining(['Asha', 'Ben']));
    expect(meta.admins.map((a: { name: string }) => a.name)).not.toContain('Gone');
  });

  it('runs bulk actions lead by lead and reports the ones it skipped', async () => {
    const a = await OutreachRepository.create({ phone: '9888888881' }, ADMIN);
    const b = await OutreachRepository.create({ phone: '9888888882' }, ADMIN);
    const results = await OutreachRepository.bulk([a.id, b.id, legacyLead, 999999], { kind: 'status', input: { status: 'interested' } }, ADMIN);
    expect(results).toEqual([
      { id: String(a.id), ok: true },
      { id: String(b.id), ok: true },
      { id: String(legacyLead), ok: false, error: expect.stringContaining('already finished signup') },
      { id: '999999', ok: false, error: 'Lead not found' },
    ]);
    expect((await OutreachRepository.bulk([a.id], { kind: 'whatsapp_sent' }, ADMIN))[0].ok).toBe(true);
    expect(await OutreachRepository.findLead(a.id)).toMatchObject({ whatsapp_sent: true, contact_attempts: 1 });

    expect(await OutreachRepository.bulk([a.id, b.id], { kind: 'delete' }, ADMIN)).toEqual([
      { id: String(a.id), ok: true },
      { id: String(b.id), ok: true },
    ]);
    expect(await events(a.id)).toEqual([]); // the timeline goes with the lead
  });

  it('imports safely: cleans phones, keeps outreach work, and skips a taken e-mail', async () => {
    const { id } = await OutreachRepository.create({ phone: '9999999991', mail: 'taken@t.in' }, ADMIN);
    await OutreachRepository.changeStatus(id, { status: 'interested' }, ADMIN);

    const result = await DriverReconciliationService.processReconciliationData(ADMIN, {
      filename: 'sheet.xlsx',
      data: [
        { driver_name: "Quote ' Name", phone: '+91 99999 99991', status: 'Active' } as never,
        { 'Driver Name': 'Number cell', Phone: 9999999992, Email: 'TAKEN@t.in' } as never,
        { driver_name: 'Done again', phone: '9000000001' } as never,
        { driver_name: 'Bad', phone: '12' } as never,
      ],
    });
    expect(result).toMatchObject({ success: true, processed_rows: 3, errors: [{ row_index: 4 }] });

    const reimported = await OutreachRepository.findLead(id);
    expect(reimported).toMatchObject({ driver_name: "Quote ' Name", outreach_status: 'interested', mail: 'taken@t.in', status: 'active' });
    const numberCell = (await OutreachRepository.list({ search: '9999999992', limit: 1, offset: 0 }, ADMIN)).leads[0];
    expect(numberCell).toMatchObject({ phone: '9999999992', mail: null, source: 'import' });
    const raw = await query('SELECT error_message FROM driver_reconciliation_rows WHERE id = $1', [numberCell.id]);
    expect(raw.rows[0].error_message).toContain('already used by another lead');
  });

  it('sync links leads and closes finished signups with a timeline entry', async () => {
    const lead = (await OutreachRepository.list({ search: '9000000002', limit: 1, offset: 0 }, ADMIN)).leads[0];
    await query(`UPDATE drivers SET onboarding_status = 'SUBSCRIPTION_ACTIVE' WHERE id = $1`, [DRIVER_MID]);
    const r = await DriverReconciliationService.syncReconciliationData(ADMIN);
    expect(r.converted).toBeGreaterThanOrEqual(1);
    expect(await OutreachRepository.findLead(lead.id)).toMatchObject({ outreach_status: 'converted', driver_id: DRIVER_MID });
    expect((await events(lead.id)).pop()).toMatchObject({ kind: 'status', to_status: 'converted', body: 'Driver finished signup', admin_name: 'Asha' });
  });

  it('gives the activity log a snapshot of a lead', async () => {
    const snaps = await loadSnapshots('outreach_lead', [String(legacyLead)]);
    // Sync copied the driver's real name onto the lead.
    expect(snaps.get(String(legacyLead))).toMatchObject({ _label: 'Done Driver', outreach_status: 'converted' });
  });

  it('detail returns the lead, its timeline, the driver and the upload', async () => {
    const d = await OutreachRepository.detail(legacyLead);
    expect(d).toMatchObject({ lead: { id: legacyLead }, driver: { t2d_id: 'T2D-DONE', name: 'Done Driver' } });
    expect(d?.upload).toBeTruthy();
    expect(await OutreachRepository.detail(999999)).toBeNull();
  });
});
