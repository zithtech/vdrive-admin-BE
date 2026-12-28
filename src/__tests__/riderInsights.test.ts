declare const jest: any;

/*
 * Rider profile lookups (GET /users/riders/:id/overview, trips, wallet, coupons, ratings, sos):
 * the SQL they send, how they shape results, and the controller guards. The database is
 * mocked; the real queries were run read-only against the dev database while building this.
 */

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { pageParams, UserManagementController as Ctl } from '../modules/user-management/userManagement.controller';
import {
  RIDER_TRIP_GROUPS,
  RiderInsightsRepository as R,
  resetRiderInsightsCache,
} from '../modules/user-management/riderInsights.repository';
import { RiderListRepository } from '../modules/user-management/riderList.repository';

const ID = '11111111-2222-4333-8444-555555555555';
const SECRETS = /\b(password|otp|wallet_pin|reset_token|fcm_token|refresh_token|device_id|metadata|idempotency_key|gateway_payload|payment_method_id)\b/;

// eslint-disable-next-line no-unused-vars
function each<T>(cases: T[], name: string, fn: (c: T) => unknown) {
  for (const c of cases) it(name.replace(/%[ps]/, typeof c === 'string' ? c : JSON.stringify(c)), () => fn(c) as any);
}

function expectParamsMatch(sql: string, params: unknown[] = []) {
  const used = new Set(Array.from(sql.matchAll(/\$(\d+)/g), (m) => Number(m[1])));
  expect(Math.max(0, ...used)).toBe(params.length);
  for (let i = 1; i <= params.length; i++) expect(used.has(i)).toBe(true);
}

/** SQL without comments and the SELECT list's safe aliases, for the secrets check. */
const selected = (sql: string) => sql.replace(/--.*$/gm, '');

async function call(handler: any, req: { params?: any; query?: any }) {
  const out: { status: number; json: any; error: unknown } = { status: 0, json: null, error: null };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
  };
  await handler({ params: {}, query: {}, ...req }, res, (e: unknown) => (out.error = e));
  return out;
}

/** Answers to_regclass checks with `tables`, everything else with `rows`. */
// eslint-disable-next-line no-unused-vars
function respond(tables: boolean, rows: (sql: string) => any[] = () => []) {
  mockQuery.mockImplementation(async (sql: string) =>
    sql.includes('to_regclass') ? { rows: [{ ok: tables }] } : { rows: rows(sql) }
  );
}

beforeEach(() => {
  mockQuery.mockReset();
  resetRiderInsightsCache();
  respond(true);
});

describe('pageParams', () => {
  it('defaults and clamps', () => {
    expect(pageParams({ query: {} } as any, 20, 50)).toEqual({ page: 1, limit: 20 });
    expect(pageParams({ query: { page: '0', limit: '999' } } as any, 20, 50)).toEqual({ page: 1, limit: 50 });
    expect(pageParams({ query: { page: '3.7', limit: '-4' } } as any, 20, 50)).toEqual({ page: 3, limit: 1 });
    expect(pageParams({ query: { page: 'x', limit: ['5'] } } as any, 20, 50)).toEqual({ page: 1, limit: 20 });
  });
});

describe('RiderInsightsRepository SQL', () => {
  const runs: [string, () => Promise<unknown>][] = [
    ['overview', () => R.getOverview(ID)],
    ['trips', () => R.getTrips(ID, 'all', 2, 10)],
    ['wallet', () => R.getWallet(ID, 1, 20)],
    ['coupons', () => R.getCoupons(ID)],
    ['ratings', () => R.getRatings(ID)],
    ['sos', () => R.getSos(ID)],
  ];
  each(runs, 'binds every parameter, keyed on the rider: %s', async ([, run]) => {
    await run();
    const calls = mockQuery.mock.calls.filter(([sql]: [string]) => !sql.includes('to_regclass'));
    expect(calls.length).toBeGreaterThan(0);
    for (const [sql, params] of calls) {
      expectParamsMatch(sql, params);
      expect(params[0]).toBe(ID);
      expect(sql).not.toMatch(/\bSELECT\s+\*/i);
      expect(sql).not.toMatch(/\b[a-z]\.\*/);
      expect(selected(sql)).not.toMatch(SECRETS);
    }
  });

  it('trips page: limit and offset, newest first, and counts per group', async () => {
    respond(true, (sql) => (sql.includes('COUNT(*)::int AS all') ? [{ all: 30, active: 1, completed: 20, cancelled: 9, cancelled_by_rider: 5, spent: '1000.5', discounts: '20', unpaid_completed: 2 }] : []));
    const out = await R.getTrips(ID, 'completed', 3, 10);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params).toEqual([ID, 10, 20]);
    expect(sql).toContain(`t.trip_status::text = 'COMPLETED'`);
    expect(sql).toMatch(/ORDER BY t\.created_at DESC/);
    expect(out.counts).toEqual({ all: 30, active: 1, completed: 20, cancelled: 9 });
    expect(out.pagination).toEqual({ page: 3, limit: 10, total: 20 });
    expect(out.summary).toMatchObject({ spent: 1000.5, discounts: 20, cancelled_by_rider: 5, unpaid_completed: 2 });
    expect(out.summary.average_fare).toBeCloseTo(50.025);
  });

  each([...RIDER_TRIP_GROUPS], 'trip group %s has its own filter', async (g) => {
    await R.getTrips(ID, g, 1, 5);
    const sql = mockQuery.mock.calls[0][0] as string;
    if (g === 'all') expect(sql).toMatch(/AND TRUE/);
    if (g === 'active') expect(sql).toContain(`'REQUESTED', 'ACCEPTED'`);
    if (g === 'cancelled') expect(sql).toContain(`'CANCELLED', 'MID_CANCELLED'`);
  });

  it('a zero paid_amount does not hide the fare', async () => {
    await R.getTrips(ID, 'all', 1, 5);
    expect(mockQuery.mock.calls[0][0]).toContain('NULLIF(t.paid_amount, 0)');
    await RiderListRepository.findOne(ID);
    expect(mockQuery.mock.calls.at(-1)[0]).toContain('NULLIF(t.paid_amount, 0)');
  });

  it('wallet: owed penalties only, and refunds and penalties skipped where the tables are missing', async () => {
    respond(false, (sql) => (sql.includes('FROM users u LEFT JOIN user_wallets') ? [{ balance: '12.5', currency: 'INR', has_unpaid_penalty: true }] : []));
    const out = await R.getWallet(ID, 1, 20);
    const sqls = mockQuery.mock.calls.map(([s]: [string]) => s);
    expect(sqls.some((s: string) => s.includes('FROM refunds'))).toBe(false);
    expect(sqls.some((s: string) => s.includes('FROM penalties'))).toBe(false);
    expect(out).toMatchObject({ balance: 12.5, has_unpaid_penalty: true, refunds: [], penalties: [], outstanding_paise: 0, auto_reload: null });

    mockQuery.mockReset();
    resetRiderInsightsCache();
    respond(true, (sql) =>
      sql.includes('FROM penalties')
        ? [{ id: 'p1', status: 'APPROVED', outstanding_paise: 5000, total_outstanding_paise: '5000' }]
        : []
    );
    const withTables = await R.getWallet(ID, 1, 20);
    const penaltySql = mockQuery.mock.calls.map(([s]: [string]) => s).find((s: string) => s.includes('FROM penalties'));
    expect(penaltySql).toContain(`p.status IN ('APPROVED', 'PARTIALLY_PAID')`);
    expect(penaltySql).toContain(`p.party_type = 'CUSTOMER'`);
    expect(withTables.outstanding_paise).toBe(5000);
    expect(withTables.penalties[0]).not.toHaveProperty('total_outstanding_paise');
  });

  it('coupons: totals the discounts and finds referrals both ways', async () => {
    respond(true, (sql) => {
      if (sql.includes('FROM coupon_usages')) return [{ discount_applied: 10.5 }, { discount_applied: 4 }];
      if (sql.includes('FROM users u WHERE u.id = $1::uuid')) return [{ referral_code: 'OLD1', referral_count: 2, active_code: 'NEW1' }];
      if (sql.includes('WHERE rr.referred_user_id')) return [{ id: 'r0', name: 'Referrer' }];
      if (sql.includes('WHERE rr.referrer_user_id')) return [{ id: 'r1' }, { id: 'r2' }];
      return [];
    });
    const out = await R.getCoupons(ID);
    expect(out).toMatchObject({ referral_code: 'NEW1', referral_count: 2, coupons_used: 2, total_discount: 14.5 });
    expect(out.referred_by).toEqual({ id: 'r0', name: 'Referrer' });
    expect(out.referred).toHaveLength(2);
  });

  it('ratings: distribution, low ratings and what the rider gave', async () => {
    respond(true, (sql) => {
      if (sql.includes('ROUND(user_rating) = 1')) return [{ average: 3.4, rated_trips: 5, r1: 1, r2: 1, r3: 0, r4: 1, r5: 2 }];
      if (sql.includes('AVG(driver_rating)')) return [{ average: 4.1, count: 3, low: 1 }];
      return [];
    });
    const out = await R.getRatings(ID);
    expect(out).toMatchObject({ average: 3.4, rated_trips: 5, low_rated: 2, given: { average: 4.1, count: 3, low: 1 } });
    expect(out.distribution).toEqual({ '1': 1, '2': 1, '3': 0, '4': 1, '5': 2 });
  });

  it('ratings with none yet', async () => {
    const out = await R.getRatings(ID);
    expect(out).toMatchObject({ average: null, rated_trips: 0, low_rated: 0, given: { average: null, count: 0, low: 0 } });
  });

  it('sos: who raised it comes from the ids, and the log join only when the table exists', async () => {
    respond(false);
    await R.getSos(ID);
    let sql = mockQuery.mock.calls.at(-1)[0] as string;
    expect(sql).toContain(`CASE WHEN s.user_id = $1 THEN 'rider' ELSE 'driver' END`);
    expect(sql).toContain('WHERE s.user_id = $1 OR t.user_id = $1');
    expect(sql).not.toContain('sos_event_logs');
    mockQuery.mockReset();
    resetRiderInsightsCache();
    respond(true);
    await R.getSos(ID);
    sql = mockQuery.mock.calls.at(-1)[0] as string;
    expect(sql).toContain('sos_event_logs');
  });

  it('overview: empty values for a rider with nothing open', async () => {
    respond(true, () => [{}]);
    expect(await R.getOverview(ID)).toEqual({
      open_tickets: 0,
      open_sos: 0,
      outstanding_paise: 0,
      last_active_at: null,
      active_sessions: 0,
      deletion_request: null,
      favourite_places: 0,
    });
  });
});

describe('RiderListRepository.findOne by code', () => {
  it('looks up a rider code case-insensitively', async () => {
    await RiderListRepository.findOne('vdu-00740');
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('UPPER(u.user_code) = UPPER($1)');
    expect(params).toEqual(['vdu-00740']);
  });
  each(['T2DU-00895', 't2du-00002', 'VDU-00740'], 'accepts the rider code %s (new T2DU and old VDU)', async (code) => {
    await RiderListRepository.findOne(code);
    expect(mockQuery.mock.calls[0][1]).toEqual([code]);
  });
  each(["VDU-1' OR 1=1", 'x', '../etc', 'VDU-', '2DU-001', "T2DU-1;--"], 'skips the database for %s', async (id) => {
    expect(await RiderListRepository.findOne(id)).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('UserManagementController rider profile', () => {
  const handlers = ['getRiderOverview', 'getRiderTrips', 'getRiderWallet', 'getRiderCoupons', 'getRiderRatings', 'getRiderSos'];
  each(handlers, '%s: 404 without touching the database for a non-UUID id', async (h) => {
    const out = await call((Ctl as any)[h], { params: { id: 'VDU-00740' } });
    expect(out.status).toBe(404);
    expect(mockQuery).not.toHaveBeenCalled();
  });
  each(handlers, '%s: 200 with data', async (h) => {
    respond(true, () => [{}]);
    const out = await call((Ctl as any)[h], { params: { id: ID } });
    expect(out.status).toBe(200);
    expect(out.json.success).toBe(true);
    expect(out.json.data).toBeDefined();
  });
  it('a database error goes to next()', async () => {
    mockQuery.mockRejectedValue(new Error('boom'));
    const out = await call(Ctl.getRiderSos, { params: { id: ID } });
    expect((out.error as Error).message).toBe('boom');
  });
  it('trips: unknown group falls back to all; paging is clamped', async () => {
    await call(Ctl.getRiderTrips, { params: { id: ID }, query: { group: 'drop table', page: '-2', limit: '500' } });
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/AND TRUE/);
    expect(params).toEqual([ID, 50, 0]);
  });
  it('trips: a known group is used', async () => {
    await call(Ctl.getRiderTrips, { params: { id: ID }, query: { group: 'cancelled' } });
    expect(mockQuery.mock.calls[0][0]).toContain('MID_CANCELLED');
  });
});
