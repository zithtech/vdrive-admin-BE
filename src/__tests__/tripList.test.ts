declare const jest: any;

/*
 * Admin Trips list (GET /trips/list, /list/export, /details/:id): request parsing, the SQL the
 * queries send, and the controller responses. The database is mocked; the real queries were run
 * read-only against the live database while building this, and tripList.pg.test.ts runs them
 * against a throwaway Postgres.
 */

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { parseTripQuery, TripListController as Ctl, TRIP_EXPORT_COLUMNS } from '../modules/trip-management/tripList.controller';
import { TripListRepository } from '../modules/trip-management/tripList.repository';
import { TRIP_VIEWS, TRIP_STATUSES, tripIssueText } from '../modules/trip-management/tripList.rules';
import { csvDocument, likePattern } from '../shared/listQuery';

const ID = '11111111-2222-4333-8444-555555555555';

/** Every $n in the SQL is bound, and every bound value is used (Postgres rejects an unused one). */
function expectParamsMatch(sql: string, params: unknown[] = []) {
  const used = new Set(Array.from(sql.matchAll(/\$(\d+)/g), (m) => Number(m[1])));
  expect(Math.max(0, ...used)).toBe(params.length);
  for (let i = 1; i <= params.length; i++) expect(used.has(i)).toBe(true);
}

async function call(handler: any, req: { params?: any; query?: any }) {
  const out: { status: number; json: any; headers: Record<string, string>; error: unknown } = { status: 0, json: null, headers: {}, error: null };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
    setHeader: (k: string, v: string) => ((out.headers[k] = v), res),
    send: (b: any) => ((out.json = b), res),
  };
  await handler({ params: {}, query: {}, ...req }, res, (e: unknown) => (out.error = e));
  return out;
}

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('parseTripQuery', () => {
  it('has safe defaults', () => {
    expect(parseTripQuery({})).toEqual({
      page: 1,
      limit: 20,
      view: 'all',
      search: undefined,
      from: undefined,
      to: undefined,
      dateBy: 'booked',
      rideTypes: [],
      booking: undefined,
      payments: [],
      driver: undefined,
      cancelBy: [],
      issues: [],
      sort: 'booked',
      order: 'desc',
    });
  });

  it('reads every filter and drops what it does not know', () => {
    const q = parseTripQuery({
      page: '3',
      limit: '500',
      view: 'attention',
      search: '  T2Dtrip-09 ',
      from: '2026-12-01',
      to: 'yesterday',
      date_by: 'pickup',
      ride_type: 'ONE_WAY,BOAT',
      booking: 'SCHEDULED',
      payment: ['due', 'free'],
      driver: 'unassigned',
      cancel_by: 'USER,ALIEN',
      issue: 'STUCK,UNKNOWN',
      sort: 'fare',
      order: 'asc',
    });
    expect(q).toMatchObject({
      page: 3,
      limit: 100,
      view: 'attention',
      search: 'T2Dtrip-09',
      from: '2026-12-01',
      to: undefined,
      dateBy: 'pickup',
      rideTypes: ['ONE_WAY'],
      booking: 'SCHEDULED',
      payments: ['due'],
      driver: 'unassigned',
      cancelBy: ['USER'],
      issues: ['STUCK'],
      sort: 'fare',
      order: 'asc',
    });
  });

  it('swaps a reversed date range, ignores bad views and clamps paging', () => {
    expect(parseTripQuery({ from: '2026-12-20', to: '2026-12-01' })).toMatchObject({ from: '2026-12-01', to: '2026-12-20' });
    expect(parseTripQuery({ view: 'DROP TABLE' }).view).toBe('all');
    expect(parseTripQuery({ page: '-4', limit: '0' })).toMatchObject({ page: 1, limit: 1 });
    expect(parseTripQuery({ search: 'x'.repeat(300) }).search).toHaveLength(100);
  });
});

describe('TripListRepository.findPage', () => {
  it('binds every parameter for each view, with all filters on', async () => {
    for (const view of TRIP_VIEWS) {
      mockQuery.mockReset();
      mockQuery.mockResolvedValue({ rows: [] });
      await TripListRepository.findPage(
        parseTripQuery({
          view,
          search: '50%_off',
          from: '2026-12-01',
          to: '2026-12-02',
          ride_type: 'ONE_WAY',
          booking: 'LIVE',
          payment: 'due',
          driver: 'assigned',
          cancel_by: 'USER',
          issue: 'UNPAID,STUCK',
        })
      );
      expect(mockQuery).toHaveBeenCalledTimes(3);
      for (const [sql, params] of mockQuery.mock.calls) expectParamsMatch(sql, params);
      const [listSql, listParams] = mockQuery.mock.calls[0];
      expect(listParams).toContain(likePattern('50%_off'));
      expect(listParams.slice(-2)).toEqual([20, 0]);
      expect(listSql).toContain('LIMIT $');
    }
  });

  it('never selects the whole trip row (it holds the start OTP)', async () => {
    await TripListRepository.findPage(parseTripQuery({}));
    const [listSql] = mockQuery.mock.calls[0];
    expect(listSql).not.toMatch(/\bt\.\*/);
    expect(listSql).not.toMatch(/\botp\b/);
  });

  it('pages, sorts by an allowed key only and filters the pickup day when asked', async () => {
    await TripListRepository.findPage(parseTripQuery({ page: '3', limit: '10', sort: 'fare; drop', order: 'asc', from: '2026-12-01', date_by: 'pickup' }));
    const [sql, params] = mockQuery.mock.calls[0];
    expect(params.slice(-2)).toEqual([10, 20]);
    expect(sql).toContain('ORDER BY t.created_at ASC');
    expect(sql).toContain('COALESCE(t.scheduled_start_time, t.created_at)');
    expect(sql).not.toContain('fare; drop');
  });

  it('returns rows, the count for the chosen tab and the now numbers', async () => {
    const counts = Object.fromEntries(TRIP_VIEWS.map((v, i) => [v, i + 1]));
    mockQuery
      .mockResolvedValueOnce({ rows: [{ trip_id: ID, issues: [] }] })
      .mockResolvedValueOnce({ rows: [{ ...counts, attention_view: 1, completed_fare: '1200.5', completed_paid: 4 }] })
      .mockResolvedValueOnce({ rows: [{ finding_driver: 2, driver_on_way: 1, on_trip: 3, upcoming: 0, attention: 5, STUCK: 1, UNPAID: 4 }] });
    const page = await TripListRepository.findPage(parseTripQuery({ view: 'attention', issue: 'UNPAID' }));
    expect(page.trips).toHaveLength(1);
    expect(page.total).toBe(1);
    expect(page.counts.completed).toBe(counts.completed);
    expect(page.totals).toEqual({ completedFare: 1200.5, completedPaid: 4 });
    expect(page.now).toEqual({
      findingDriver: 2,
      driverOnWay: 1,
      onTrip: 3,
      upcoming: 0,
      attention: 5,
      issues: { OPEN_SOS: 0, STUCK: 1, NO_DRIVER_SOON: 0, UNPAID: 4 },
    });
  });

  it('runs the now numbers with no filters at all', async () => {
    await TripListRepository.findPage(parseTripQuery({ search: 'x', from: '2026-12-01' }));
    const [, params] = mockQuery.mock.calls[2];
    expect(params).toBeUndefined();
  });
});

describe('TripListRepository.findOne', () => {
  it('looks up by id or trip code, and runs no query for junk', async () => {
    expect(await TripListRepository.findOne("x'; drop table trips")).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();

    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await TripListRepository.findOne('T2Dtrip-0953')).toBeNull();
    expect(mockQuery.mock.calls[0][0]).toContain('UPPER(t.trip_code) = UPPER($1)');

    mockQuery
      .mockResolvedValueOnce({ rows: [{ trip_id: ID, issues: [] }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx1' }] })
      .mockResolvedValueOnce({ rows: [] });
    const trip = await TripListRepository.findOne(ID);
    expect(trip).toMatchObject({ trip_id: ID, trip_transactions: [{ id: 'tx1' }], sos_events: [] });
    expect(mockQuery.mock.calls[1][0]).toContain('t.trip_id = $1');
    expect(mockQuery.mock.calls[2][1]).toEqual([ID]);
  });

  it("still opens the trip when a side table can't be read, and binds every query", async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/FROM trips t/.test(sql)) return { rows: [{ trip_id: ID, trip_code: 'T2Dtrip-0953', issues: [] }] };
      if (/FROM refunds|FROM support_calls/.test(sql)) throw new Error('relation does not exist');
      if (/FROM admin_audit_logs/.test(sql)) return { rows: [{ action: 'TRIP_FORCE_COMPLETED', summary: 'x · y' }, { action: 'SOMETHING_NEW', summary: 'plain' }] };
      if (/FROM driver_location_history/.test(sql)) return { rows: [{ points: 12, started_at: 'a', ended_at: 'b' }] };
      return { rows: [] };
    });
    const trip = await TripListRepository.findOne(ID);
    expect(trip).toMatchObject({ refunds: [], calls: [], route: { points: 12, started_at: 'a', ended_at: 'b' } });
    expect(trip?.admin_actions).toEqual([
      expect.objectContaining({ label: expect.any(String), detail: 'y' }),
      expect.objectContaining({ label: 'Something new', detail: null }),
    ]);
    for (const [sql, params] of mockQuery.mock.calls) expectParamsMatch(sql, params);
    const audit = mockQuery.mock.calls.find(([sql]: [string]) => /admin_audit_logs/.test(sql));
    expect(audit[1]).toEqual([[ID, 'T2Dtrip-0953']]);
  });
});

describe('TripListRepository.findRoute', () => {
  it('resolves the trip first, and runs no query for junk', async () => {
    expect(await TripListRepository.findRoute('../../etc')).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
    expect(await TripListRepository.findRoute('T2Dtrip-0953')).toBeNull();
    expect(mockQuery).toHaveBeenCalledTimes(1);

    mockQuery.mockResolvedValueOnce({ rows: [{ trip_id: ID }] }).mockResolvedValueOnce({ rows: [{ lat: 13, lng: 80 }] });
    expect(await TripListRepository.findRoute('T2Dtrip-0953')).toEqual({ trip_id: ID, points: [{ lat: 13, lng: 80 }] });
    for (const [sql, params] of mockQuery.mock.calls) expectParamsMatch(sql, params);
  });
});

describe('TripListController', () => {
  it('list answers with the page and its paging', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const out = await call(Ctl.list, { query: { page: '2', limit: '5' } });
    expect(out.status).toBe(200);
    expect(out.json.data).toMatchObject({ trips: [], total: 0, page: 2, limit: 5 });
  });

  it('list rows say which actions they allow', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ trip_id: ID, trip_status: 'ACCEPTED', driver_id: ID, issues: [] }] });
    const out = await call(Ctl.list, { query: {} });
    expect(out.json.data.trips[0].actions.assign).toMatchObject({ ok: false });
    expect(out.json.data.trips[0].actions.cancel).toEqual({ ok: true });
  });

  it('detail adds the actions and what cancelling would do', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ trip_id: ID, trip_status: 'LIVE', driver_id: ID, issues: [], payment_status: 'PENDING', paid_amount: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const out = await call(Ctl.detail, { params: { id: ID } });
    expect(out.status).toBe(200);
    expect(out.json.data.actions.complete).toEqual({ ok: true });
    expect(out.json.data.cancel_outcome).toMatchObject({ becomes: 'MID_CANCELLED', fee: 'none', refund: 'none' });
  });

  it('route is 404 for an unknown trip and sends the points otherwise', async () => {
    expect((await call(Ctl.route, { params: { id: 'T2Dtrip-1' } })).status).toBe(404);
    mockQuery.mockResolvedValueOnce({ rows: [{ trip_id: ID }] }).mockResolvedValueOnce({ rows: [] });
    const out = await call(Ctl.route, { params: { id: ID } });
    expect(out.status).toBe(200);
    expect(out.json.data).toEqual({ trip_id: ID, points: [] });
  });

  it('detail is 404 for an unknown trip', async () => {
    const out = await call(Ctl.detail, { params: { id: 'nope' } });
    expect(out.status).toBe(404);
  });

  it('export sends a CSV with safe cells and the row headers', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ trip_code: 'T2Dtrip-1', trip_status: 'COMPLETED', user_name: '=HYPERLINK("x")', created_at: new Date('2026-12-01T10:00:00Z'), issues: [{ code: 'UNPAID', severity: 'warning' }] }],
    });
    const out = await call(Ctl.export, { query: {} });
    expect(out.status).toBe(200);
    expect(out.headers['Content-Type']).toContain('text/csv');
    expect(out.headers['X-Export-Rows']).toBe('1');
    expect(out.json).toContain("'=HYPERLINK");
    expect(out.json).toContain('2026-12-01T10:00:00.000Z');
    expect(out.json).toContain('Completed but not paid');
  });

  it('passes database errors on', async () => {
    mockQuery.mockRejectedValue(new Error('down'));
    const out = await call(Ctl.list, { query: {} });
    expect((out.error as Error).message).toBe('down');
  });
});

describe('rules', () => {
  it('knows every trip status in the database enum', () => {
    expect([...TRIP_STATUSES].sort()).toEqual(
      [
        'REQUESTED', 'ACCEPTED', 'ARRIVING', 'ARRIVED', 'LIVE', 'COMPLETED', 'CANCELLED', 'MID_CANCELLED',
        'DESTINATION_REACHED', 'ASSIGNED', 'VERIFICATION_PENDING', 'WAITING', 'RETURN_STARTED', 'RETURN_REACHED', 'DAY_HALT',
      ].sort()
    );
  });

  it('every export column has a header and the issue text reads well', () => {
    expect(csvDocument(TRIP_EXPORT_COLUMNS, []).split(',').length).toBe(TRIP_EXPORT_COLUMNS.length);
    expect(tripIssueText({ code: 'STUCK', severity: 'critical' })).toMatch(/Stuck/);
  });
});
