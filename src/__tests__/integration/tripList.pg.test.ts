/*
 * Admin Trips list against a real Postgres: the tabs, "Needs attention" (stuck, no driver soon,
 * unpaid, open SOS), payment states, India-time date filters, search, export and one trip.
 *
 * It creates tables and inserts rows, so it runs ONLY against a local throwaway database:
 *
 *   docker run -d --rm --name vd-it-pg -e POSTGRES_PASSWORD=it -e POSTGRES_DB=vd_test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   TRIPS_PG_IT=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_PASSWORD=it DB_NAME=vd_test PGSSLMODE=disable \
 *     npx jest src/__tests__/integration/tripList.pg.test.ts
 *   docker stop vd-it-pg
 *
 * Without TRIPS_PG_IT=1, a local host and "test" in the database name, it is skipped.
 */
import { connectDatabase, query } from '../../shared/database';
import { ROUTE_MAX_POINTS, TripListRepository } from '../../modules/trip-management/tripList.repository';
import { parseTripQuery } from '../../modules/trip-management/tripList.controller';

const SAFE =
  process.env.TRIPS_PG_IT === '1' &&
  ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.DB_HOST)) &&
  /test/i.test(String(process.env.DB_NAME));

const suite = SAFE
  ? describe
  : (name: string) =>
      describe(name, () => {
        it('skipped: needs TRIPS_PG_IT=1 and a local *test* database (see the top of this file)', () => undefined);
      });

/** Our rows use this UUID prefix, so cleanup touches nothing else. */
const uid = (n: number) => `0000b7a1-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RIDER = uid(9001);
const DRIVER = uid(9002);
const VEHICLE = uid(9003);

// Only the columns the trip queries read. IF NOT EXISTS / ADD COLUMN so other suites' tables can share the database.
const SCHEMA = `
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE TABLE IF NOT EXISTS users (id uuid PRIMARY KEY);
  ALTER TABLE users ADD COLUMN IF NOT EXISTS user_code varchar, ADD COLUMN IF NOT EXISTS full_name text,
    ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text, ADD COLUMN IF NOT EXISTS phone_number varchar;
  CREATE TABLE IF NOT EXISTS drivers (id uuid PRIMARY KEY, t2d_id varchar, full_name text, status text, onboarding_status text,
    rating numeric DEFAULT 0, is_deleted boolean DEFAULT false, created_at timestamp DEFAULT now());
  ALTER TABLE drivers ADD COLUMN IF NOT EXISTS full_name text, ADD COLUMN IF NOT EXISTS first_name text, ADD COLUMN IF NOT EXISTS last_name text,
    ADD COLUMN IF NOT EXISTS phone_number varchar, ADD COLUMN IF NOT EXISTS t2d_id varchar;
  CREATE TABLE IF NOT EXISTS vehicles (id uuid PRIMARY KEY);
  ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS vehicle_number varchar, ADD COLUMN IF NOT EXISTS model varchar;
  CREATE TABLE IF NOT EXISTS trips (trip_id uuid PRIMARY KEY DEFAULT gen_random_uuid());
  ALTER TABLE trips
    ADD COLUMN IF NOT EXISTS user_id uuid, ADD COLUMN IF NOT EXISTS driver_id uuid, ADD COLUMN IF NOT EXISTS vehicle_id uuid,
    ADD COLUMN IF NOT EXISTS trip_code varchar, ADD COLUMN IF NOT EXISTS trip_status text, ADD COLUMN IF NOT EXISTS ride_type text,
    ADD COLUMN IF NOT EXISTS service_type text, ADD COLUMN IF NOT EXISTS booking_type text, ADD COLUMN IF NOT EXISTS cancel_by text,
    ADD COLUMN IF NOT EXISTS cancel_reason text, ADD COLUMN IF NOT EXISTS payment_status text, ADD COLUMN IF NOT EXISTS notes text,
    ADD COLUMN IF NOT EXISTS package_hours int, ADD COLUMN IF NOT EXISTS outstation_trip_type varchar,
    ADD COLUMN IF NOT EXISTS original_scheduled_start_time timestamp, ADD COLUMN IF NOT EXISTS scheduled_start_time timestamp,
    ADD COLUMN IF NOT EXISTS actual_pickup_time timestamp, ADD COLUMN IF NOT EXISTS actual_drop_time timestamp,
    ADD COLUMN IF NOT EXISTS assigned_at timestamp, ADD COLUMN IF NOT EXISTS started_at timestamp, ADD COLUMN IF NOT EXISTS ended_at timestamp,
    ADD COLUMN IF NOT EXISTS created_at timestamp DEFAULT now(), ADD COLUMN IF NOT EXISTS updated_at timestamp DEFAULT now(),
    ADD COLUMN IF NOT EXISTS arrived_at timestamptz,
    ADD COLUMN IF NOT EXISTS pickup_lat numeric, ADD COLUMN IF NOT EXISTS pickup_lng numeric, ADD COLUMN IF NOT EXISTS pickup_address text,
    ADD COLUMN IF NOT EXISTS drop_lat numeric, ADD COLUMN IF NOT EXISTS drop_lng numeric, ADD COLUMN IF NOT EXISTS drop_address text,
    ADD COLUMN IF NOT EXISTS distance_km numeric, ADD COLUMN IF NOT EXISTS estimated_distance_m int,
    ADD COLUMN IF NOT EXISTS trip_duration_minutes int, ADD COLUMN IF NOT EXISTS waiting_time_minutes int,
    ADD COLUMN IF NOT EXISTS base_fare numeric, ADD COLUMN IF NOT EXISTS waiting_charges numeric, ADD COLUMN IF NOT EXISTS driver_allowance numeric,
    ADD COLUMN IF NOT EXISTS platform_fee numeric, ADD COLUMN IF NOT EXISTS day_halt_charges numeric, ADD COLUMN IF NOT EXISTS additional_charges numeric,
    ADD COLUMN IF NOT EXISTS discount numeric, ADD COLUMN IF NOT EXISTS coupon_code varchar, ADD COLUMN IF NOT EXISTS total_fare numeric,
    ADD COLUMN IF NOT EXISTS paid_amount numeric DEFAULT 0, ADD COLUMN IF NOT EXISTS user_rating numeric, ADD COLUMN IF NOT EXISTS driver_rating numeric,
    ADD COLUMN IF NOT EXISTS re_dispatch_count int, ADD COLUMN IF NOT EXISTS vehicle_number varchar, ADD COLUMN IF NOT EXISTS vehicle_model varchar,
    ADD COLUMN IF NOT EXISTS pricing_model varchar, ADD COLUMN IF NOT EXISTS pricing_version int,
    ADD COLUMN IF NOT EXISTS estimated_pickup_fare_paise int, ADD COLUMN IF NOT EXISTS estimated_ride_fare_paise int,
    ADD COLUMN IF NOT EXISTS estimated_total_fare_paise int, ADD COLUMN IF NOT EXISTS estimated_tax_paise int,
    ADD COLUMN IF NOT EXISTS estimated_ride_seconds int, ADD COLUMN IF NOT EXISTS actual_ride_seconds int,
    ADD COLUMN IF NOT EXISTS day_halt_count int, ADD COLUMN IF NOT EXISTS total_day_halt_paise int,
    ADD COLUMN IF NOT EXISTS final_pickup_fare_paise int, ADD COLUMN IF NOT EXISTS final_ride_fare_paise int,
    ADD COLUMN IF NOT EXISTS final_day_halt_fare_paise int, ADD COLUMN IF NOT EXISTS final_tax_paise int,
    ADD COLUMN IF NOT EXISTS final_total_fare_paise bigint, ADD COLUMN IF NOT EXISTS fare_finalized_at timestamptz,
    ADD COLUMN IF NOT EXISTS otp varchar;
  CREATE TABLE IF NOT EXISTS sos_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, trip_id uuid, status varchar, user_type varchar,
    created_at timestamp DEFAULT now(), resolved_at timestamp);
  CREATE TABLE IF NOT EXISTS trip_transactions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), trip_id uuid, sequence_no int,
    event_type text, status text, actor_type text, actor_id uuid, actor_name text, changed_fields text[], old_value jsonb, new_value jsonb,
    notes text, metadata jsonb, failure_reason text, event_at timestamptz DEFAULT now());
  -- What the drawer shows beside the trip. Same shapes as production; other suites may share them.
  CREATE TABLE IF NOT EXISTS admin_users (id uuid PRIMARY KEY, name text, email text, contact text, role text, role_id uuid, is_deleted boolean DEFAULT false, password text);
  CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), admin_id uuid, action varchar(60) NOT NULL, entity_type varchar(40) NOT NULL,
    entity_id varchar(64), before_state jsonb, after_state jsonb, reason text, ip_address inet, user_agent text,
    created_at timestamptz NOT NULL DEFAULT now());
  ALTER TABLE admin_audit_logs
    ADD COLUMN IF NOT EXISTS module VARCHAR(40), ADD COLUMN IF NOT EXISTS summary TEXT, ADD COLUMN IF NOT EXISTS entity_label TEXT,
    ADD COLUMN IF NOT EXISTS admin_name VARCHAR(255), ADD COLUMN IF NOT EXISTS metadata JSONB;
  CREATE TABLE IF NOT EXISTS payments (id serial PRIMARY KEY, trip_id varchar, payment_type varchar, amount numeric, status varchar,
    razorpay_payment_id varchar, created_at timestamp DEFAULT now());
  CREATE TABLE IF NOT EXISTS refunds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), party_type varchar, party_id uuid, trip_id uuid,
    paid_paise bigint, charge_paise bigint, refund_paise bigint, reason text, status varchar, failure_reason text,
    approved_at timestamptz, created_at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS penalties (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), trip_id uuid, party_type varchar, party_id uuid,
    amount_paise bigint, outstanding_paise bigint, status varchar, reason text, review_note text, compensation_paise bigint,
    compensation_status varchar, created_at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS support_calls (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), direction varchar, party_type varchar,
    phone_number varchar, caller_name varchar, reason varchar, outcome varchar, duration_seconds int, notes text, trip_code varchar,
    handled_by uuid, started_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
  CREATE TABLE IF NOT EXISTS driver_location_history (id bigserial PRIMARY KEY, trip_id varchar, driver_id varchar,
    latitude double precision, longitude double precision, speed double precision, heading double precision, recorded_at timestamptz);
`;

async function cleanup() {
  const like = '0000b7a1-%';
  await query(`DELETE FROM trip_transactions WHERE trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM payments WHERE trip_id LIKE $1`, [like]);
  await query(`DELETE FROM refunds WHERE trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM penalties WHERE trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM support_calls WHERE trip_code LIKE 'ITT-%'`);
  await query(`DELETE FROM driver_location_history WHERE trip_id LIKE $1`, [like]);
  await query(`DELETE FROM admin_users WHERE id::text LIKE $1`, [like]);
  await query(`DELETE FROM sos_events WHERE trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM trips WHERE trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM vehicles WHERE id::text LIKE $1`, [like]);
  await query(`DELETE FROM drivers WHERE id::text LIKE $1`, [like]);
  await query(`DELETE FROM users WHERE id::text LIKE $1`, [like]);
}

type Spec = {
  status: string;
  booking?: 'LIVE' | 'SCHEDULED';
  driver?: boolean;
  payment?: string | null;
  /** SQL for the times, relative to NOW(); stored the way the API stores them (UTC, no zone). */
  created?: string;
  updated?: string;
  starts?: string | null;
  fare?: number;
  finalPaise?: number;
  rideType?: string;
  cancelBy?: string;
  pickup?: string;
};

const ago = (iv: string) => `(NOW() AT TIME ZONE 'UTC') - INTERVAL '${iv}'`;
const ahead = (iv: string) => `(NOW() AT TIME ZONE 'UTC') + INTERVAL '${iv}'`;

async function trip(n: number, s: Spec) {
  await query(
    `INSERT INTO trips (trip_id, trip_code, user_id, driver_id, vehicle_id, trip_status, booking_type, ride_type, service_type,
                        payment_status, total_fare, final_total_fare_paise, cancel_by, pickup_address, drop_address, otp,
                        created_at, updated_at, scheduled_start_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'DRIVER_ONLY', $9, $10, $11, $12, $13, 'Somewhere else', '4321',
             ${s.created ?? ago('1 day')}, ${s.updated ?? s.created ?? ago('1 day')}, ${s.starts === undefined ? s.created ?? ago('1 day') : s.starts ?? 'NULL'})`,
    [
      uid(n),
      `ITT-${String(n).padStart(4, '0')}`,
      RIDER,
      s.driver ? DRIVER : null,
      s.driver ? VEHICLE : null,
      s.status,
      s.booking ?? 'LIVE',
      s.rideType ?? 'ONE_WAY',
      s.payment === undefined ? (s.status === 'COMPLETED' ? 'PAID' : 'PENDING') : s.payment,
      s.fare ?? 100,
      s.finalPaise ?? null,
      s.cancelBy ?? null,
      s.pickup ?? 'Anna Nagar',
    ]
  );
}

const codes = (rows: Record<string, unknown>[]) => rows.map((r) => String(r.trip_code)).sort();
const code = (n: number) => `ITT-${String(n).padStart(4, '0')}`;
const issueCodes = (rows: any[], n: number) => (rows.find((r) => r.trip_code === code(n))?.issues ?? []).map((i: any) => i.code);
const page = (q: Record<string, unknown>) => TripListRepository.findPage(parseTripQuery({ limit: '100', ...q }));

suite('trip list (Postgres)', () => {
  beforeAll(async () => {
    await connectDatabase();
    await query(SCHEMA);
    await cleanup();
    await query(`INSERT INTO users (id, user_code, full_name, phone_number) VALUES ($1, 'ITU-1', 'Meena Rider', '+919800000001')`, [RIDER]);
    await query(`INSERT INTO drivers (id, full_name, phone_number, t2d_id) VALUES ($1, 'Ravi Driver', '+919800000002', 'T2D-IT1')`, [DRIVER]);
    await query(`INSERT INTO vehicles (id, vehicle_number, model) VALUES ($1, 'TN01AB1234', 'Swift')`, [VEHICLE]);

    await trip(1, { status: 'COMPLETED', driver: true, fare: 250, finalPaise: 30000 }); // clean, paid: fare comes from the final paise
    await trip(2, { status: 'COMPLETED', driver: true, payment: 'PENDING' }); // UNPAID
    await trip(3, { status: 'COMPLETED', driver: true, payment: 'FAILED' }); // UNPAID, payment failed
    await trip(4, { status: 'REQUESTED', created: ago('2 hours') }); // STUCK: searching for 2 hours
    await trip(5, { status: 'REQUESTED', created: ago('10 minutes') }); // still searching, fine
    await trip(6, { status: 'REQUESTED', booking: 'SCHEDULED', created: ago('3 days'), starts: ahead('1 hour') }); // NO_DRIVER_SOON
    await trip(7, { status: 'REQUESTED', booking: 'SCHEDULED', created: ago('3 days'), starts: ahead('2 days') }); // upcoming, fine
    await trip(8, { status: 'ARRIVED', driver: true, created: ago('6 hours') }); // STUCK: arrived 6 hours ago
    await trip(9, { status: 'ACCEPTED', driver: true, booking: 'SCHEDULED', created: ago('5 days'), starts: ahead('3 hours') }); // upcoming + on the way, fine
    await trip(10, { status: 'LIVE', driver: true, created: ago('30 hours'), updated: ago('25 hours') }); // STUCK: no update for 25 h
    await trip(11, { status: 'DAY_HALT', driver: true, created: ago('30 hours'), updated: ago('5 hours') }); // on a trip, fine
    await trip(12, { status: 'CANCELLED', cancelBy: 'USER' }); // payment: none
    await trip(13, { status: 'MID_CANCELLED', driver: true, cancelBy: 'DRIVER', payment: 'PAID' }); // paid stays paid
    await trip(14, { status: 'WAITING', driver: true, created: ago('1 hour') }); // OPEN_SOS
    await query(`INSERT INTO sos_events (trip_id, status) VALUES ($1, 'ACTIVE'), ($2, 'RESOLVED')`, [uid(14), uid(11)]);
    // Booked 19:00 UTC on 1 Dec = 00:30 on 2 Dec in India.
    await trip(15, { status: 'CANCELLED', cancelBy: 'SYSTEM', created: `TIMESTAMP '2025-12-01 19:00:00'`, starts: `TIMESTAMP '2025-12-03 04:00:00'`, rideType: 'OUTSTATION_ONE_WAY' });
    await query(
      `INSERT INTO trip_transactions (trip_id, sequence_no, event_type, status, actor_type, notes)
       VALUES ($1, 2, 'trip_accepted', 'success', 'driver', NULL), ($1, 1, 'trip_requested', 'success', 'user', 'booked')`,
      [uid(8)]
    );
  });

  afterAll(async () => {
    if (!SAFE) return;
    await cleanup();
  });

  // Our rows only: every query is narrowed to our rider's phone.
  const mine = { search: '+919800000001' };

  it('puts each trip in the right tab and counts them', async () => {
    const p = await page(mine);
    expect(p.total).toBe(15);
    expect(p.counts).toEqual({
      all: 15,
      attention: 7,
      finding_driver: 4,
      upcoming: 3,
      driver_on_way: 2,
      on_trip: 3,
      completed: 3,
      cancelled: 2,
      mid_cancelled: 1,
    });
    expect(codes((await page({ ...mine, view: 'on_trip' })).trips)).toEqual([code(10), code(11), code(14)]);
    expect(codes((await page({ ...mine, view: 'upcoming' })).trips)).toEqual([code(6), code(7), code(9)]);
  });

  it('flags what needs attention, worst first, and filters by issue', async () => {
    const p = await page({ ...mine, view: 'attention' });
    expect(codes(p.trips)).toEqual([code(2), code(3), code(4), code(6), code(8), code(10), code(14)]);
    expect(issueCodes(p.trips, 2)).toEqual(['UNPAID']);
    expect(issueCodes(p.trips, 4)).toEqual(['STUCK']);
    expect(issueCodes(p.trips, 6)).toEqual(['NO_DRIVER_SOON']);
    expect(issueCodes(p.trips, 8)).toEqual(['STUCK']);
    expect(issueCodes(p.trips, 10)).toEqual(['STUCK']);
    expect(issueCodes(p.trips, 14)).toEqual(['OPEN_SOS']);
    expect(p.trips.find((r) => r.trip_code === code(14))?.issues[0]).toMatchObject({ severity: 'critical', value: 1 });

    const unpaid = await page({ ...mine, view: 'attention', issue: 'UNPAID' });
    expect(codes(unpaid.trips)).toEqual([code(2), code(3)]);
    expect(unpaid.total).toBe(2);
    expect(unpaid.counts.attention).toBe(7);
  });

  it('reads each payment for what it means', async () => {
    const p = await page(mine);
    const state = (n: number) => p.trips.find((r) => r.trip_code === code(n))?.payment_state;
    expect([state(1), state(2), state(3), state(5), state(12), state(13)]).toEqual(['paid', 'due', 'failed', 'pending', 'none', 'paid']);
    expect(codes((await page({ ...mine, payment: 'due,failed' })).trips)).toEqual([code(2), code(3)]);
  });

  it('uses the final fare when there is one, and totals completed fares', async () => {
    const p = await page({ ...mine, view: 'completed' });
    expect(p.trips.find((r) => r.trip_code === code(1))?.fare).toBe(300);
    expect(p.totals).toEqual({ completedFare: 500, completedPaid: 1 });
  });

  it('filters by the booking or pickup day in India time', async () => {
    expect(codes((await page({ ...mine, from: '2025-12-02', to: '2025-12-02' })).trips)).toEqual([code(15)]);
    expect((await page({ ...mine, from: '2025-12-01', to: '2025-12-01' })).total).toBe(0);
    expect(codes((await page({ ...mine, from: '2025-12-03', to: '2025-12-03', date_by: 'pickup' })).trips)).toEqual([code(15)]);
  });

  it('filters by ride type, booking, driver and who cancelled', async () => {
    expect(codes((await page({ ...mine, ride_type: 'OUTSTATION_ONE_WAY' })).trips)).toEqual([code(15)]);
    expect((await page({ ...mine, booking: 'SCHEDULED' })).total).toBe(3);
    expect((await page({ ...mine, driver: 'unassigned' })).total).toBe(6);
    expect(codes((await page({ ...mine, cancel_by: 'USER,SYSTEM' })).trips)).toEqual([code(12), code(15)]);
  });

  it('searches the trip, rider, driver, vehicle and address', async () => {
    for (const term of ['ITT-0008', 'Meena', 'Ravi Dri', 'T2D-IT1', 'TN01AB', 'anna nag']) {
      expect((await page({ search: term })).total).toBeGreaterThan(0);
    }
    expect((await page({ search: '100%' })).total).toBe(0);
  });

  it('sorts and pages', async () => {
    const asc = await page({ ...mine, sort: 'booked', order: 'asc', limit: '2', page: '1' });
    expect(asc.trips.map((r) => r.trip_code)).toEqual([code(15), code(9)]);
    const second = await page({ ...mine, sort: 'booked', order: 'asc', limit: '2', page: '2' });
    expect(second.trips).toHaveLength(2);
    expect(second.total).toBe(15);
  });

  it('never sends the start OTP, and sends times with a zone', async () => {
    const p = await page({ ...mine, view: 'cancelled' });
    const r = p.trips.find((x) => x.trip_code === code(15))!;
    expect(r).not.toHaveProperty('otp');
    expect((r.created_at as Date).toISOString()).toBe('2025-12-01T19:00:00.000Z');
  });

  it('counts the now numbers across every trip', async () => {
    const p = await page({ ...mine, from: '2020-01-01', to: '2020-01-02' });
    expect(p.total).toBe(0);
    expect(p.now.attention).toBeGreaterThanOrEqual(7);
    expect(p.now.issues.STUCK).toBeGreaterThanOrEqual(3);
    expect(p.now.onTrip).toBeGreaterThanOrEqual(3);
  });

  it('exports the same set', async () => {
    const { rows, truncated } = await TripListRepository.findForExport(parseTripQuery({ ...mine, view: 'attention' }));
    expect(rows).toHaveLength(7);
    expect(truncated).toBe(false);
  });

  it('finds one trip by id or code, with its history in order', async () => {
    const byCode = await TripListRepository.findOne('itt-0008');
    expect(byCode?.trip_id).toBe(uid(8));
    expect(byCode?.driver_name).toBe('Ravi Driver');
    expect(byCode?.car_number).toBe('TN01AB1234');
    expect(byCode?.trip_transactions.map((t: any) => t.event_type)).toEqual(['trip_requested', 'trip_accepted']);
    expect(byCode).not.toHaveProperty('otp');

    const withSos = await TripListRepository.findOne(uid(14));
    expect(withSos?.sos_events).toHaveLength(1);
    expect(await TripListRepository.findOne(uid(99999))).toBeNull();
  });

  it('opens a trip with what admins did, its money, its calls and how much GPS it has', async () => {
    // The activity log is append-only, so these rows go against a trip made just for this run.
    const id = `0000b7a1-0000-4000-8000-${Date.now().toString(16).padStart(12, '0').slice(-12)}`;
    const tripCode = `ITT-${String(Date.now()).slice(-7)}`;
    const AGENT = uid(9100);
    await query(`INSERT INTO trips (trip_id, trip_code, user_id, trip_status, total_fare, payment_status) VALUES ($1, $2, $3, 'MID_CANCELLED', 400, 'PAID')`, [id, tripCode, RIDER]);
    await query(
      `INSERT INTO admin_audit_logs (action, entity_type, entity_id, summary, reason, admin_name, created_at) VALUES
         ('TRIP_FARE_CHANGED', 'trip', $1, 'Trip fare changed ITT · ₹300 → ₹400', 'Toll paid in cash', 'Asha', NOW() - INTERVAL '2 hours'),
         ('TRIP_CANCELLED', 'trip', $2, 'Trip cancelled', 'NO_SHOW: rider unreachable', 'Asha', NOW() - INTERVAL '1 hour'),
         ('TRIP_CANCELLED', 'rider', $1, 'Not this trip', NULL, 'Asha', NOW())`,
      [id, tripCode]
    );
    await query(`INSERT INTO payments (trip_id, payment_type, amount, status) VALUES ($1, 'TRIP', 400, 'captured')`, [id]);
    await query(`INSERT INTO refunds (trip_id, party_type, paid_paise, charge_paise, refund_paise, status) VALUES ($1, 'USER', 40000, 0, 40000, 'PENDING_REVIEW')`, [id]);
    await query(`INSERT INTO penalties (trip_id, party_type, amount_paise, outstanding_paise, status) VALUES ($1, 'DRIVER', 5000, 5000, 'PENDING')`, [id]);
    await query(`INSERT INTO admin_users (id, name) VALUES ($1, 'Call Agent')`, [AGENT]);
    await query(`INSERT INTO support_calls (direction, party_type, reason, outcome, trip_code, handled_by) VALUES ('INBOUND', 'RIDER', 'TRIP_ISSUE', 'RESOLVED', LOWER($1), $2)`, [tripCode, AGENT]);
    await query(
      `INSERT INTO driver_location_history (trip_id, latitude, longitude, recorded_at)
       SELECT $1, 13 + g / 1000.0, 80 + g / 1000.0, NOW() - INTERVAL '1 hour' + g * INTERVAL '1 second' FROM generate_series(1, 5) g`,
      [id]
    );

    const d = await TripListRepository.findOne(id);
    expect(d?.admin_actions.map((a: any) => [a.action, a.label, a.reason])).toEqual([
      ['TRIP_CANCELLED', 'Cancelled trip', 'NO_SHOW: rider unreachable'],
      ['TRIP_FARE_CHANGED', 'Changed fare of trip', 'Toll paid in cash'],
    ]);
    expect(d?.admin_actions[1].detail).toBe('₹300 → ₹400');
    expect(d?.admin_actions[0].detail).toBeNull();
    expect(d?.payments).toHaveLength(1);
    expect(d?.refunds[0]).toMatchObject({ refund_paise: '40000', status: 'PENDING_REVIEW' });
    expect(d?.penalties[0]).toMatchObject({ party_type: 'DRIVER', amount_paise: '5000' });
    expect(d?.calls[0]).toMatchObject({ outcome: 'RESOLVED', handled_by_name: 'Call Agent' });
    expect(d?.route.points).toBe(5);
    expect(new Date(String(d?.route.started_at)).getTime()).toBeLessThan(new Date(String(d?.route.ended_at)).getTime());

    const plain = await TripListRepository.findOne(uid(12));
    expect(plain).toMatchObject({ admin_actions: [], payments: [], refunds: [], penalties: [], calls: [], route: { points: 0, started_at: null } });
  });

  it('sends a route replay oldest first, thinned on long trips but keeping both ends', async () => {
    await query(
      `INSERT INTO driver_location_history (trip_id, latitude, longitude, speed, recorded_at)
       SELECT $1, 13 + g / 100000.0, 80 + g / 100000.0, 8, TIMESTAMPTZ '2026-01-01 10:00:00+00' + g * INTERVAL '1 second'
         FROM generate_series(1, 4500) g`,
      [uid(10)]
    );
    const long = await TripListRepository.findRoute(code(10));
    expect(long?.trip_id).toBe(uid(10));
    const pts = long!.points;
    expect(pts.length).toBeLessThanOrEqual(ROUTE_MAX_POINTS);
    expect(pts.length).toBeGreaterThan(ROUTE_MAX_POINTS / 2);
    expect(pts[0].lat).toBeCloseTo(13.00001, 6);
    expect(pts[pts.length - 1].lat).toBeCloseTo(13.045, 6);
    expect(pts.every((p, i) => i === 0 || new Date(p.recorded_at) > new Date(pts[i - 1].recorded_at))).toBe(true);

    expect((await TripListRepository.findRoute(uid(12)))?.points).toEqual([]);
    expect(await TripListRepository.findRoute('ITT-999999')).toBeNull();
    expect(await TripListRepository.findRoute('not a trip')).toBeNull();
  });
});
