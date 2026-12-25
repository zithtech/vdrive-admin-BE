/*
 * Compliance rules against a real Postgres: the SQL in driverCompliance.ts (expiry windows, OCR
 * dates, SOS, ratings), the Needs attention counts and the expiry write.
 *
 * It creates tables and inserts rows, so it runs ONLY against a local throwaway database:
 *
 *   docker run -d --rm --name vd-it-pg -e POSTGRES_PASSWORD=it -e POSTGRES_DB=vd_test -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DRIVER_PG_IT=1 DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=postgres DB_PASSWORD=it DB_NAME=vd_test PGSSLMODE=disable \
 *     npx jest src/__tests__/integration/driverCompliance.pg.test.ts
 *   docker stop vd-it-pg
 *
 * Without DRIVER_PG_IT=1, a local host and "test" in the database name, it is skipped.
 */
import { connectDatabase, query } from '../../shared/database';
import {
  COMPLIANCE_LATERAL,
  DriverComplianceRepository as C,
  ISSUE_COUNT_COLUMNS,
  issueCountsFrom,
  NEEDS_ATTENTION,
  OCR_EXPIRY,
  type ComplianceIssue,
} from '../../modules/driver-management/driverCompliance';

const SAFE =
  process.env.DRIVER_PG_IT === '1' &&
  ['127.0.0.1', 'localhost', '::1'].includes(String(process.env.DB_HOST)) &&
  /test/i.test(String(process.env.DB_NAME));

const suite = SAFE
  ? describe
  : (name: string) =>
      describe(name, () => {
        it('skipped: needs DRIVER_PG_IT=1 and a local *test* database (see the top of this file)', () => undefined);
      });

/** Our rows use this UUID prefix, so cleanup touches nothing else. */
const uid = (n: number) => `0000a11c-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** YYYY-MM-DD n days after `today`. */
const dayFrom = (today: string) => (n: number) => {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const codes = (issues: ComplianceIssue[] | null) => (issues || []).map((i) => i.code + (i.doc_type ? `:${i.doc_type}` : '')).sort();

const SCHEMA = `
  CREATE EXTENSION IF NOT EXISTS pgcrypto;
  CREATE TABLE IF NOT EXISTS drivers (id uuid PRIMARY KEY, t2d_id varchar, full_name text, status text, onboarding_status text,
    rating numeric DEFAULT 0, is_deleted boolean DEFAULT false, created_at timestamp DEFAULT now());
  CREATE TABLE IF NOT EXISTS driver_documents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), driver_id uuid, document_type varchar,
    status varchar, expiry_date date, ocr_extracted_expiry varchar, extracted_data jsonb);
  CREATE TABLE IF NOT EXISTS driver_ride_wallets (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), driver_id uuid, available_balance numeric DEFAULT 0);
  CREATE TABLE IF NOT EXISTS trips (trip_id uuid PRIMARY KEY DEFAULT gen_random_uuid(), driver_id uuid, driver_rating numeric);
  CREATE TABLE IF NOT EXISTS sos_events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, trip_id uuid, status varchar, user_type varchar,
    created_at timestamp DEFAULT now(), resolved_at timestamp);
`;

async function cleanup() {
  const like = '0000a11c-%';
  await query(`DELETE FROM sos_events WHERE user_id::text LIKE $1 OR trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM trips WHERE driver_id::text LIKE $1 OR trip_id::text LIKE $1`, [like]);
  await query(`DELETE FROM driver_documents WHERE driver_id::text LIKE $1`, [like]);
  await query(`DELETE FROM driver_ride_wallets WHERE driver_id::text LIKE $1`, [like]);
  await query(`DELETE FROM drivers WHERE id::text LIKE $1`, [like]);
}

suite('driver compliance (Postgres)', () => {
  let day: ReturnType<typeof dayFrom> = dayFrom('2000-01-01');
  const ddmm = (iso: string) => iso.split('-').reverse().join('/');
  const MANDATORY = ['aadhaar_card', 'pan_card', 'profile_selfie'];

  const doc = (n: number, type: string, status = 'verified', expiry: string | null = null, ocr: string | null = null) =>
    query(`INSERT INTO driver_documents (driver_id, document_type, status, expiry_date, ocr_extracted_expiry) VALUES ($1,$2,$3,$4::date,$5)`, [
      uid(n),
      type,
      status,
      expiry,
      ocr,
    ]);

  beforeAll(async () => {
    await connectDatabase();
    for (const stmt of SCHEMA.split(';').map((s) => s.trim()).filter(Boolean)) await query(stmt);
    await cleanup();
    // "Today" as the SQL sees it (India time), so the windows line up exactly.
    const today = (await query(`SELECT ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::text AS t`)).rows[0].t as string;
    day = dayFrom(today);

    const drivers: [number, string, number][] = [
      [1, 'active', 4.8], // clean
      [2, 'active', 4.5], // expired licence, empty wallet
      [3, 'active', 4.5], // licence expiring, date only from OCR
      [4, 'active', 4.5], // boundaries: today and day 30 are "expiring", day 31 is not
      [5, 'active', 4.5], // rejected (with a past date: not "expired") and pending
      [6, 'active', 3.0], // low rating, 5 rated trips
      [7, 'active', 3.0], // low rating, only 4 rated trips: not flagged
      [8, 'active', 4.5], // open SOS: one raised by the driver, one by a rider on their trip
      [9, 'suspended', 4.0], // restricted and expired
      [10, 'active', 4.5], // no documents at all
    ];
    for (const [n, status, rating] of drivers) {
      await query(`INSERT INTO drivers (id, t2d_id, full_name, status, onboarding_status, rating) VALUES ($1,$2,$3,$4,'ACTIVE',$5)`, [
        uid(n),
        `IT${n}`,
        `IT driver ${n}`,
        status,
        rating,
      ]);
      await query(`INSERT INTO driver_ride_wallets (driver_id, available_balance) VALUES ($1,$2)`, [uid(n), n === 2 ? 0 : 500]);
      if (n === 10) continue;
      for (const t of MANDATORY) {
        if (n === 4 && t === 'pan_card') await doc(n, t, 'verified', day(30));
        else if (n === 4 && t === 'aadhaar_card') await doc(n, t, 'verified', day(31));
        else if (n === 5 && t === 'pan_card') await doc(n, t, 'rejected', day(-10));
        else if (n === 5 && t === 'profile_selfie') await doc(n, t, 'pending');
        else await doc(n, t);
      }
    }
    await doc(1, 'driving_license', 'verified', day(200));
    await doc(2, 'driving_license', 'verified', day(-1));
    await doc(3, 'driving_license', 'verified', null, ddmm(day(10)));
    await doc(4, 'driving_license', 'verified', day(0));
    for (const n of [5, 6, 7, 8]) await doc(n, 'driving_license', 'verified', day(400));
    await doc(9, 'driving_license', 'verified', day(-30));
    for (let k = 0; k < 5; k++) await query(`INSERT INTO trips (driver_id, driver_rating) VALUES ($1, 3)`, [uid(6)]);
    for (let k = 0; k < 4; k++) await query(`INSERT INTO trips (driver_id, driver_rating) VALUES ($1, 3)`, [uid(7)]);
    await query(`INSERT INTO trips (trip_id, driver_id) VALUES ($1,$2)`, [uid(808), uid(8)]);
    await query(`INSERT INTO sos_events (user_id, trip_id, status, user_type) VALUES ($1,$2,'ACTIVE','driver')`, [uid(8), uid(808)]);
    await query(`INSERT INTO sos_events (user_id, trip_id, status, user_type) VALUES ($1,$2,'ACKNOWLEDGED','customer')`, [uid(900), uid(808)]);
    await query(`INSERT INTO sos_events (user_id, trip_id, status, user_type) VALUES ($1,$2,'RESOLVED','customer')`, [uid(901), uid(808)]);
  });

  afterAll(async () => {
    if (SAFE) await cleanup();
  });

  it('reads OCR dates safely, clamping impossible days', async () => {
    const vals = ['12/05/2030', '12-05-2030', ' 01/01/2020 ', '31/02/2024', '29/02/2023', '31/04/2025', '00/01/2025', '15/13/2025', 'garbage', '1/1/2025'];
    const r = await query(`SELECT v, ${OCR_EXPIRY('v')}::text AS d FROM unnest($1::text[]) v`, [vals]);
    const got = Object.fromEntries(r.rows.map((x: { v: string; d: string | null }) => [x.v, x.d]));
    expect(got).toEqual({
      '12/05/2030': '2030-05-12',
      '12-05-2030': '2030-05-12',
      ' 01/01/2020 ': '2020-01-01',
      '31/02/2024': '2024-02-29',
      '29/02/2023': '2023-02-28',
      '31/04/2025': '2025-04-30',
      '00/01/2025': null,
      '15/13/2025': null,
      garbage: null,
      '1/1/2025': null,
    });
  });

  it('flags each driver with exactly the expected issues', async () => {
    const expected: Record<number, string[]> = {
      1: [],
      2: ['DOC_EXPIRED:driving_license', 'WALLET_EMPTY'],
      3: ['DOC_EXPIRING:driving_license'],
      4: ['DOC_EXPIRING:driving_license', 'DOC_EXPIRING:pan_card'],
      5: ['DOC_PENDING:profile_selfie', 'DOC_REJECTED:pan_card'],
      6: ['LOW_RATING'],
      7: [],
      8: ['OPEN_SOS'],
      9: ['DOC_EXPIRED:driving_license'],
      10: ['DOC_MISSING:aadhaar_card', 'DOC_MISSING:driving_license', 'DOC_MISSING:pan_card', 'DOC_MISSING:profile_selfie'],
    };
    for (const [n, want] of Object.entries(expected)) {
      expect([n, codes(await C.forDriver(uid(Number(n))))]).toEqual([n, [...want].sort()]);
    }
  });

  it('carries the details the UI shows, worst first', async () => {
    expect((await C.forDriver(uid(8)))![0]).toMatchObject({ code: 'OPEN_SOS', severity: 'critical', value: 2 });
    expect(Number((await C.forDriver(uid(6)))![0].value)).toBe(3);
    expect((await C.forDriver(uid(3)))![0].date).toBe(day(10));
    const two = (await C.forDriver(uid(2)))!;
    expect(two.map((i) => i.severity)).toEqual(['critical', 'info']);
    expect((await C.forDriver(uid(4)))!.map((i) => i.date)).toEqual([day(0), day(30)]);
  });

  it('counts Needs attention and each issue the same way the list filters', async () => {
    const r = await query(
      `SELECT COUNT(*) FILTER (WHERE ${NEEDS_ATTENTION})::int AS attention, ${ISSUE_COUNT_COLUMNS}
       FROM drivers d ${COMPLIANCE_LATERAL} WHERE d.id::text LIKE '0000a11c-%'`
    );
    expect(r.rows[0].attention).toBe(8); // 2,3,4,5,6,8,9,10
    expect(issueCountsFrom(r.rows[0])).toEqual({
      DOC_EXPIRED: 2,
      DOC_EXPIRING: 2,
      DOC_MISSING: 1,
      DOC_REJECTED: 1,
      DOC_PENDING: 1,
      OPEN_SOS: 1,
      LOW_RATING: 1,
      LICENSE_EXPIRY_UNKNOWN: 0,
      WALLET_EMPTY: 1,
    });
  });

  it('an expiry an admin saves replaces the OCR date; clearing falls back to it', async () => {
    const dl = (await query(`SELECT id FROM driver_documents WHERE driver_id = $1 AND document_type = 'driving_license'`, [uid(3)])).rows[0].id;
    expect((await C.setDocumentExpiry(uid(3), dl, day(300))).expiry_date).toBe(day(300));
    expect(codes(await C.forDriver(uid(3)))).toEqual([]);
    await C.setDocumentExpiry(uid(3), dl, null);
    expect(codes(await C.forDriver(uid(3)))).toEqual(['DOC_EXPIRING:driving_license']);
  });

  it("won't touch another driver's document", async () => {
    const dl = (await query(`SELECT id FROM driver_documents WHERE driver_id = $1 AND document_type = 'driving_license'`, [uid(3)])).rows[0].id;
    await expect(C.setDocumentExpiry(uid(4), dl, day(5))).rejects.toMatchObject({ statusCode: 404 });
    expect((await query(`SELECT expiry_date FROM driver_documents WHERE id = $1`, [dl])).rows[0].expiry_date).toBeNull();
  });

  it('unknown or malformed drivers return null', async () => {
    expect(await C.forDriver(uid(999))).toBeNull();
    expect(await C.forDriver('IT1')).toBeNull();
  });
});
