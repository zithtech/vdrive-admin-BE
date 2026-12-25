/*
 * Rider "Needs attention" rules against a real Postgres: the SQL in riderAttention.ts (stuck
 * trips, cancel window, ratings, SOS both ways, tickets, deletion requests, unpaid fares,
 * wallet) through the Riders list, its counts and filters, the stat card and one rider.
 *
 * It creates tables and inserts rows, so it runs ONLY against a local throwaway database:
 *
 *   docker run -d --rm --name vd-it-pg -e POSTGRES_PASSWORD=it -e POSTGRES_DB=vd_test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   RIDER_PG_IT=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_PASSWORD=it DB_NAME=vd_test PGSSLMODE=disable \
 *     npx jest src/__tests__/integration/riderAttention.pg.test.ts
 *   docker stop vd-it-pg
 *
 * Without RIDER_PG_IT=1, a local host and "test" in the database name, it is skipped.
 */
import { connectDatabase, query } from '../../shared/database';
import { RiderListRepository } from '../../modules/user-management/riderList.repository';
import { parseRiderQuery } from '../../modules/user-management/userManagement.controller';
import { RIDER_ISSUE_CODES, riderIssueText, type RiderIssue } from '../../modules/user-management/riderAttention';

const SAFE =
  process.env.RIDER_PG_IT === '1' &&
  ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.DB_HOST)) &&
  /test/i.test(String(process.env.DB_NAME));

const suite = SAFE
  ? describe
  : (name: string) =>
      describe(name, () => {
        it('skipped: needs RIDER_PG_IT=1 and a local *test* database (see the top of this file)', () => undefined);
      });

/** Our rows use this UUID prefix, so cleanup touches nothing else. */
const uid = (n: number) => `0000a11d-0000-4000-8000-${String(n).padStart(12, '0')}`;
const code = (n: number) => `ITR-${String(n).padStart(4, '0')}`;
const codes = (issues: RiderIssue[] | undefined) => (issues || []).map((i) => i.code).sort();

// Only the columns the rider queries read. IF NOT EXISTS / ADD COLUMN so the driver test's tables can share the database.
const SCHEMA = `
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE TABLE IF NOT EXISTS users (id uuid PRIMARY KEY);
  ALTER TABLE users ADD COLUMN IF NOT EXISTS user_code varchar, ADD COLUMN IF NOT EXISTS full_name text,
    ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text, ADD COLUMN IF NOT EXISTS phone_number varchar,
    ADD COLUMN IF NOT EXISTS alternate_contact varchar, ADD COLUMN IF NOT EXISTS email varchar, ADD COLUMN IF NOT EXISTS status text DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS gender text, ADD COLUMN IF NOT EXISTS date_of_birth date,
    ADD COLUMN IF NOT EXISTS language varchar, ADD COLUMN IF NOT EXISTS profile_url text, ADD COLUMN IF NOT EXISTS emergency_contacts jsonb,
    ADD COLUMN IF NOT EXISTS phone_verified boolean DEFAULT false, ADD COLUMN IF NOT EXISTS onboarding_status text,
    ADD COLUMN IF NOT EXISTS has_unpaid_penalty boolean DEFAULT false, ADD COLUMN IF NOT EXISTS referral_code varchar,
    ADD COLUMN IF NOT EXISTS referral_count int, ADD COLUMN IF NOT EXISTS wallet_balance numeric DEFAULT 0,
    ADD COLUMN IF NOT EXISTS is_deleted boolean DEFAULT false, ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now(),
    ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();
  CREATE TABLE IF NOT EXISTS user_wallets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, balance numeric);
  CREATE TABLE IF NOT EXISTS drivers (id uuid PRIMARY KEY);
  ALTER TABLE drivers ADD COLUMN IF NOT EXISTS full_name text, ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text,
    ADD COLUMN IF NOT EXISTS t2d_id varchar, ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS onboarding_status text,
    ADD COLUMN IF NOT EXISTS rating numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS is_deleted boolean DEFAULT false,
    ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now();
  CREATE TABLE IF NOT EXISTS trips (trip_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  ALTER TABLE trips ADD COLUMN IF NOT EXISTS user_id uuid, ADD COLUMN IF NOT EXISTS driver_id uuid, ADD COLUMN IF NOT EXISTS trip_code varchar,
    ADD COLUMN IF NOT EXISTS trip_status text, ADD COLUMN IF NOT EXISTS cancel_by text, ADD COLUMN IF NOT EXISTS payment_status text,
    ADD COLUMN IF NOT EXISTS final_total_fare_paise bigint, ADD COLUMN IF NOT EXISTS paid_amount numeric DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_fare numeric, ADD COLUMN IF NOT EXISTS user_rating numeric, ADD COLUMN IF NOT EXISTS driver_rating numeric,
    ADD COLUMN IF NOT EXISTS scheduled_start_time timestamp, ADD COLUMN IF NOT EXISTS actual_drop_time timestamp,
    ADD COLUMN IF NOT EXISTS ended_at timestamp, ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now(),
    ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now();
  CREATE TABLE IF NOT EXISTS sos_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, trip_id uuid, status varchar, user_type varchar,
    created_at timestamp DEFAULT now(), resolved_at timestamp);
  CREATE TABLE IF NOT EXISTS user_support_tickets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, status varchar);
  CREATE TABLE IF NOT EXISTS deletion_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, status text, reason varchar,
    requested_at timestamptz, scheduled_deletion_date timestamptz, cancelled_at timestamptz, completed_at timestamptz)
`;

async function cleanup() {
  const like = '0000a11d-%';
  await query(`DELETE FROM sos_events WHERE user_id::text LIKE $1 OR trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM trips WHERE user_id::text LIKE $1 OR trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM user_support_tickets WHERE user_id::text LIKE $1`, [like]);
  await query(`DELETE FROM deletion_requests WHERE user_id::text LIKE $1`, [like]);
  await query(`DELETE FROM user_wallets WHERE user_id::text LIKE $1`, [like]);
  await query(`DELETE FROM users WHERE id::text LIKE $1`, [like]);
}

type TripSpec = {
  status: string;
  cancelBy?: string;
  payment?: string;
  rating?: number;
  /** Interval strings, e.g. '2 hours'. */
  createdAgo?: string;
  updatedAgo?: string;
  /** Interval from now; negative for the past, e.g. '1 day' or '-2 hours'. */
  startsIn?: string;
  id?: string;
  code?: string;
};

const trip = (n: number, t: TripSpec) =>
  query(
    `INSERT INTO trips (trip_id, user_id, trip_code, trip_status, cancel_by, payment_status, user_rating, total_fare,
                        created_at, updated_at, scheduled_start_time)
     VALUES (COALESCE($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, 100,
             NOW() - $8::interval, NOW() - $9::interval, CASE WHEN $10::text IS NULL THEN NULL ELSE NOW() + $10::interval END)`,
    [
      t.id ?? null,
      uid(n),
      t.code ?? null,
      t.status,
      t.cancelBy ?? null,
      t.payment ?? (t.status === 'COMPLETED' ? 'PAID' : null),
      t.rating ?? null,
      t.createdAgo ?? '1 day',
      t.updatedAgo ?? t.createdAgo ?? '1 day',
      t.startsIn ?? null,
    ]
  );
const times = (k: number, fn: () => Promise<unknown>) => Array.from({ length: k }).reduce<Promise<unknown>>((p) => p.then(fn), Promise.resolve());

/** Rider number → the issue codes it must have. */
const EXPECTED: Record<number, string[]> = {
  1: [], // clean: completed and paid, rated 5
  2: ['OPEN_SOS'], // raised an alert
  3: ['OPEN_SOS'], // a driver raised one on their trip (and a resolved one doesn't count)
  4: [], // only resolved or cancelled alerts
  5: ['STUCK_TRIP'], // live search 2 hours old
  6: [], // live search 10 minutes old; scheduled search for tomorrow, booked days ago
  7: ['STUCK_TRIP'], // driver arrived 4 hours ago, nothing since
  8: [], // driver arrived 1 hour ago; scheduled pickup accepted long ago, starting in 2 hours
  9: ['STUCK_TRIP'], // live, last update 25 hours ago
  10: [], // live, last update 5 hours ago (a long outstation ride)
  11: ['PENALTY_OWED'],
  12: ['OPEN_TICKETS'], // one in progress, one resolved, one closed
  13: ['DELETION_REQUESTED'],
  14: [], // asked, then cancelled: the latest request wins
  15: ['HIGH_CANCEL_RATE'], // 3 of 4 recent bookings
  16: [], // 3 of 7 recent bookings
  17: [], // 5 cancellations, all 40 days ago
  18: [], // 2 of 2: below the minimum of 3
  19: ['LOW_RATING'], // 3 ratings averaging 3
  20: [], // 2 ratings averaging 1: too few to judge
  21: [], // one 4★ rating and many unrated (0) trips: not dragged down
  22: ['UNPAID_FARE'], // completed, payment pending and one failed
  23: [], // completed and refunded
  24: ['NEGATIVE_WALLET'], // info only: not in Needs attention
  25: ['NEGATIVE_WALLET', 'STUCK_TRIP'], // critical plus info
  // 26: deleted account with an open SOS: never listed
};

suite('rider needs attention (Postgres)', () => {
  beforeAll(async () => {
    await connectDatabase();
    for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await query(stmt);
    await cleanup();

    for (let n = 1; n <= 26; n++) {
      await query(
        `INSERT INTO users (id, user_code, full_name, status, has_unpaid_penalty, wallet_balance, is_deleted)
         VALUES ($1, $2, $3, 'active', $4, $5, $6)`,
        [uid(n), code(n), `IT rider ${n}`, n === 11, n === 24 || n === 25 ? -50 : 100, n === 26]
      );
    }
    await query(`INSERT INTO user_wallets (user_id, balance) VALUES ($1, -50)`, [uid(24)]);

    await trip(1, { status: 'COMPLETED', rating: 5 });
    // SOS
    await query(`INSERT INTO sos_events (user_id, status, user_type) VALUES ($1, 'ACTIVE', 'customer')`, [uid(2)]);
    await trip(3, { status: 'COMPLETED', id: uid(303) });
    await query(`INSERT INTO sos_events (user_id, trip_id, status, user_type) VALUES ($1, $2, 'ACKNOWLEDGED', 'driver')`, [uid(900), uid(303)]);
    await query(`INSERT INTO sos_events (user_id, trip_id, status, user_type) VALUES ($1, $2, 'RESOLVED', 'driver')`, [uid(901), uid(303)]);
    await query(`INSERT INTO sos_events (user_id, status) VALUES ($1, 'RESOLVED'), ($1, 'cancelled')`, [uid(4)]);
    await query(`INSERT INTO sos_events (user_id, status) VALUES ($1, 'ACTIVE')`, [uid(26)]);
    // Stuck trips
    await trip(5, { status: 'REQUESTED', createdAgo: '2 hours', code: 'IT-T5' });
    await trip(6, { status: 'REQUESTED', createdAgo: '10 minutes' });
    await trip(6, { status: 'REQUESTED', createdAgo: '3 days', startsIn: '1 day' });
    await trip(7, { status: 'ARRIVED', createdAgo: '5 hours', updatedAgo: '4 hours', code: 'IT-T7' });
    await trip(8, { status: 'ARRIVED', createdAgo: '2 hours', updatedAgo: '1 hour' });
    await trip(8, { status: 'ACCEPTED', createdAgo: '5 days', updatedAgo: '5 days', startsIn: '2 hours' });
    await trip(9, { status: 'LIVE', createdAgo: '30 hours', updatedAgo: '25 hours' });
    await trip(10, { status: 'LIVE', createdAgo: '6 hours', updatedAgo: '5 hours' });
    await trip(25, { status: 'DAY_HALT', createdAgo: '4 days', updatedAgo: '3 days' });
    // Tickets and deletion
    await query(`INSERT INTO user_support_tickets (user_id, status) VALUES ($1,'in_progress'), ($1,'resolved'), ($1,'Closed')`, [uid(12)]);
    await query(
      `INSERT INTO deletion_requests (user_id, status, requested_at, scheduled_deletion_date) VALUES ($1, 'PENDING', NOW(), NOW() + INTERVAL '7 days')`,
      [uid(13)]
    );
    await query(
      `INSERT INTO deletion_requests (user_id, status, requested_at) VALUES ($1, 'PENDING', NOW() - INTERVAL '5 days'), ($1, 'CANCELLED', NOW() - INTERVAL '1 day')`,
      [uid(14)]
    );
    // Cancellations
    await times(3, () => trip(15, { status: 'CANCELLED', cancelBy: 'USER', createdAgo: '3 days' }));
    await trip(15, { status: 'COMPLETED', createdAgo: '2 days' });
    await times(3, () => trip(16, { status: 'MID_CANCELLED', cancelBy: 'USER', createdAgo: '3 days' }));
    await times(4, () => trip(16, { status: 'COMPLETED', createdAgo: '2 days' }));
    await times(5, () => trip(17, { status: 'CANCELLED', cancelBy: 'USER', createdAgo: '40 days' }));
    await times(2, () => trip(18, { status: 'CANCELLED', cancelBy: 'USER', createdAgo: '3 days' }));
    // Ratings
    for (const r of [3, 2, 4]) await trip(19, { status: 'COMPLETED', rating: r });
    for (const r of [1, 1]) await trip(20, { status: 'COMPLETED', rating: r });
    await trip(21, { status: 'COMPLETED', rating: 4 });
    await times(5, () => trip(21, { status: 'COMPLETED', rating: 0 }));
    // Payment
    await trip(22, { status: 'COMPLETED', payment: 'PENDING' });
    await trip(22, { status: 'COMPLETED', payment: 'FAILED' });
    await trip(23, { status: 'COMPLETED', payment: 'REFUNDED' });
  });

  afterAll(async () => {
    if (SAFE) await cleanup();
  });

  const page = (raw: Record<string, string> = {}) =>
    RiderListRepository.findPage(parseRiderQuery({ search: 'ITR-', limit: '100', ...raw }));

  it('flags exactly the expected issues on every rider', async () => {
    const all = await page();
    const got = Object.fromEntries(all.riders.map((r) => [Number(String(r.user_code).slice(4)), codes(r.issues)]));
    expect(got).toEqual(Object.fromEntries(Object.entries(EXPECTED).map(([n, c]) => [Number(n), [...c].sort()])));
  });

  it('puts critical issues first and carries what the screen needs', async () => {
    const r25 = await RiderListRepository.findOne(code(25));
    expect(r25!.issues.map((i) => i.severity)).toEqual(['critical', 'info']);
    const stuck = (await RiderListRepository.findOne(code(7)))!.issues[0];
    expect(stuck).toMatchObject({ code: 'STUCK_TRIP', severity: 'critical', value: 1, trip_code: 'IT-T7', trip_status: 'ARRIVED' });
    expect(stuck.trip_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(stuck.since).toBeTruthy();
    const sos = (await RiderListRepository.findOne(code(3)))!.issues[0];
    expect(sos).toMatchObject({ code: 'OPEN_SOS', value: 1 });
    const cancel = (await RiderListRepository.findOne(code(15)))!.issues[0];
    expect(cancel).toMatchObject({ code: 'HIGH_CANCEL_RATE', count: 3, value: 0.75 });
    const rating = (await RiderListRepository.findOne(code(19)))!.issues[0];
    expect(Number(rating.value)).toBe(3);
    expect((await RiderListRepository.findOne(code(22)))!.issues[0]).toMatchObject({ code: 'UNPAID_FARE', value: 2 });
    const del = (await RiderListRepository.findOne(code(13)))!.issues[0];
    expect(del.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await RiderListRepository.findOne(code(21)))!.rating).toBe(4);
    for (const n of Object.keys(EXPECTED))
      for (const i of (await RiderListRepository.findOne(code(Number(n))))!.issues) expect(riderIssueText(i)).not.toMatch(/undefined|NaN/);
  });

  it('counts the Needs attention tab, each issue, and the stat card the same way', async () => {
    const actionable = Object.values(EXPECTED).filter((c) => c.some((x) => x !== 'NEGATIVE_WALLET')).length;
    const view = await page({ view: 'attention' });
    expect(view.total).toBe(actionable);
    expect(view.counts.attention).toBe(actionable);
    expect(view.riders.map((r) => r.user_code)).not.toContain(code(24));
    for (const c of RIDER_ISSUE_CODES) {
      expect([c, view.issueCounts[c]]).toEqual([c, Object.values(EXPECTED).filter((x) => x.includes(c)).length]);
    }
    const stats = await RiderListRepository.getStats();
    // The stat card covers every rider in the database; ours are the only ones in a fresh test database.
    expect(stats.attention).toBeGreaterThanOrEqual(actionable);
  });

  it('narrows to the picked issues, any of them, without changing the tab count', async () => {
    const stuck = await page({ view: 'attention', issue: 'STUCK_TRIP' });
    expect(stuck.riders.map((r) => r.user_code).sort()).toEqual([code(25), code(5), code(7), code(9)].sort());
    expect(stuck.counts.attention).toBe((await page({ view: 'attention' })).counts.attention);
    const two = await page({ view: 'attention', issue: 'OPEN_SOS,PENALTY_OWED' });
    expect(two.riders.map((r) => r.user_code).sort()).toEqual([code(11), code(2), code(3)].sort());
    // An issue filter outside the attention view is ignored.
    expect((await page({ issue: 'OPEN_SOS' })).total).toBe(25);
    // Info only: nobody in the view has just a negative wallet.
    expect((await page({ view: 'attention', issue: 'NEGATIVE_WALLET' })).riders.map((r) => r.user_code)).toEqual([code(25)]);
  });

  it('exports the issues', async () => {
    const out = await RiderListRepository.findForExport(parseRiderQuery({ search: 'ITR-', view: 'attention' }));
    expect(out.rows.length).toBe((await page({ view: 'attention' })).total);
    expect(out.rows.every((r) => r.issues.length > 0)).toBe(true);
  });
});
