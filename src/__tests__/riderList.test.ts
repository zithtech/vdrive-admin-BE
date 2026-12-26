declare const jest: any;

/*
 * Riders list (GET /users/riders, /stats, /export, /:id): request parsing, the SQL the queries
 * send, and the controller responses. The database is mocked; the real queries were run
 * read-only against the dev database while building this.
 */

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { parseRiderQuery, UserManagementController as Ctl } from '../modules/user-management/userManagement.controller';
import { RiderListRepository, RIDER_VIEWS } from '../modules/user-management/riderList.repository';
import { csvDocument, likePattern } from '../shared/listQuery';

const ID = '11111111-2222-4333-8444-555555555555';

// The base no-unused-vars rule misreads parameter names in function types.
// eslint-disable-next-line no-unused-vars
function each<T>(cases: T[], name: string, fn: (c: T) => unknown) {
  for (const c of cases) it(name.replace(/%[ps]/, typeof c === 'string' ? c : JSON.stringify(c)), () => fn(c) as any);
}

/** Every $n in the SQL is bound, and every bound value is used (Postgres rejects an unused one). */
function expectParamsMatch(sql: string, params: unknown[] = []) {
  const used = new Set(Array.from(sql.matchAll(/\$(\d+)/g), (m) => Number(m[1])));
  expect(Math.max(0, ...used)).toBe(params.length);
  for (let i = 1; i <= params.length; i++) expect(used.has(i)).toBe(true);
}

async function call(handler: any, req: { params?: any; query?: any }) {
  const out: { status: number; json: any; headers: Record<string, string>; error: unknown } = {
    status: 0,
    json: null,
    headers: {},
    error: null,
  };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
    setHeader: (k: string, v: string) => ((out.headers[k] = v), res),
    send: (b: any) => ((out.json = b), res),
  };
  await handler({ params: {}, query: {}, ...req }, res, (e: unknown) => (out.error = e));
  return out;
}

const countsRow = { all: 9, active: 6, on_trip: 1, inactive: 1, restricted: 2, attention: 3 };
/** What the counts query returns: the tab counts plus the filtered attention count and one column per issue. */
const countsDbRow = { ...countsRow, attention_view: 2, issue_STUCK_TRIP: 1, issue_OPEN_TICKETS: 2 };

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('parseRiderQuery', () => {
  it('has safe defaults', () => {
    expect(parseRiderQuery({})).toEqual({
      page: 1,
      limit: 15,
      view: 'all',
      search: undefined,
      statuses: [],
      activity: undefined,
      ratingMin: undefined,
      ratingMax: undefined,
      joinedFrom: undefined,
      joinedTo: undefined,
      sort: 'joined',
      order: 'desc',
      issues: [],
    });
  });

  it('drops unknown values', () => {
    const q = parseRiderQuery({
      view: 'online',
      status: 'active,deleted,blocked',
      activity: 'sometimes',
      joined_from: '2026-02-30x',
      order: 'up',
    });
    expect(q.view).toBe('all');
    expect(q.statuses).toEqual(['active', 'blocked']);
    expect(q.activity).toBeUndefined();
    expect(q.joinedFrom).toBeUndefined();
    expect(q.order).toBe('desc');
  });

  it('clamps paging and rating, and treats a full rating range as no filter', () => {
    const q = parseRiderQuery({ page: '-2', limit: '5000', rating_min: '0', rating_max: '5' });
    expect([q.page, q.limit, q.ratingMin, q.ratingMax]).toEqual([1, 100, undefined, undefined]);
    expect(parseRiderQuery({ rating_min: '7' }).ratingMin).toBe(5);
    expect(parseRiderQuery({ search: ` ${'y'.repeat(250)} ` }).search).toHaveLength(100);
  });

  each(['new', 'recent', 'lapsed'], 'accepts activity %s', (a) => {
    expect(parseRiderQuery({ activity: a }).activity).toBe(a);
  });
});

describe('RiderListRepository SQL', () => {
  const variants: Record<string, string>[] = [
    {},
    { view: 'on_trip' },
    { view: 'restricted', search: 'ab' },
    { status: 'active,suspended', activity: 'new' },
    { activity: 'recent', rating_min: '3' },
    { activity: 'lapsed', rating_max: '4' },
    { joined_from: '2026-01-01', joined_to: '2026-02-01', sort: 'cancel_rate', order: 'asc' },
    { search: 'x', status: 'blocked', activity: 'new', rating_min: '1', rating_max: '4', joined_from: '2026-01-01', joined_to: '2026-12-31', view: 'inactive' },
    { view: 'attention' },
    { view: 'attention', issue: 'STUCK_TRIP,OPEN_SOS', search: 'a' },
    // An issue filter outside the attention view binds nothing.
    { view: 'all', issue: 'STUCK_TRIP' },
  ];

  each(variants, 'findPage binds every parameter for %s', async (v) => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery(v));
    for (const [sql, params] of mockQuery.mock.calls) expectParamsMatch(sql, params);
  });

  each(variants, 'findForExport binds every parameter for %s', async (v) => {
    await RiderListRepository.findForExport(parseRiderQuery(v));
    const [sql, params] = mockQuery.mock.calls[0];
    expectParamsMatch(sql, params);
  });

  it('never selects whole user rows (password, OTP, PIN, tokens)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({}));
    await RiderListRepository.findOne(ID);
    for (const [sql] of mockQuery.mock.calls) {
      expect(sql).not.toMatch(/\bu\.\*|SELECT \*/);
      expect(sql).not.toMatch(/password|wallet_pin|reset_token|fcm_token|\botp\b/);
    }
  });

  it('escapes LIKE wildcards in the search', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({ search: '50%_off\\' }));
    expect(mockQuery.mock.calls[0][1][0]).toBe('%50\\%\\_off\\\\%');
    expect(likePattern('a%b')).toBe('%a\\%b%');
  });

  it('falls back to newest first for an unknown sort', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({ sort: 'password', order: 'asc' }));
    expect(mockQuery.mock.calls[0][0]).toMatch(/ORDER BY u\.created_at ASC NULLS LAST, u\.id ASC/);
  });

  each([...RIDER_VIEWS], 'total for view %s is that tab count', async (view) => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    const page = await RiderListRepository.findPage(parseRiderQuery({ view }));
    // Needs attention without an issue filter: attention_view equals attention in a real database.
    expect(page.total).toBe(view === 'attention' ? countsDbRow.attention_view : countsRow[view as keyof typeof countsRow]);
    expect(page.counts).toEqual(countsRow);
  });

  it('pages with LIMIT/OFFSET after the filters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({ page: '3', limit: '20', search: 'a' }));
    expect(mockQuery.mock.calls[0][1].slice(-2)).toEqual([20, 40]);
  });

  it('keeps total_trips as the completed count for older screens', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: ID, completed_trips: 7, status: 'active' }] })
      .mockResolvedValueOnce({ rows: [countsDbRow] });
    const page = await RiderListRepository.findPage(parseRiderQuery({}));
    expect(page.riders[0].total_trips).toBe(7);
  });

  it('looks up the current trip for listed rows only, not in the counts', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({ view: 'on_trip' }));
    const [[rowsSql], [countsSql]] = mockQuery.mock.calls;
    expect(rowsSql).toMatch(/LEFT JOIN LATERAL[\s\S]*\) ct ON TRUE/);
    expect(rowsSql).toMatch(/ct\.trip_id AS current_trip_id/);
    expect(countsSql).not.toMatch(/\) ct ON TRUE/);
  });

  it('sorts by last booking', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    await RiderListRepository.findPage(parseRiderQuery({ sort: 'last_booking' }));
    expect(mockQuery.mock.calls[0][0]).toMatch(/ORDER BY s\.last_booking_at DESC NULLS LAST/);
  });

  it('Needs attention: every row has an actionable issue; the issue filter is any-of', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    const page = await RiderListRepository.findPage(parseRiderQuery({ view: 'attention', issue: 'STUCK_TRIP,OPEN_TICKETS' }));
    const [[rowsSql, rowsParams], [countsSql, countsParams]] = mockQuery.mock.calls;
    expect(rowsSql).toMatch(/jsonb_path_exists\(ri\.issues, '\$\[\*\] \? \(@\.severity != "info"\)'\)/);
    expect(rowsSql).toMatch(/e->>'code' = ANY\(\$1::text\[\]\)/);
    expect(rowsParams[0]).toEqual(['STUCK_TRIP', 'OPEN_TICKETS']);
    expect(countsParams).toEqual([['STUCK_TRIP', 'OPEN_TICKETS']]);
    expect(countsSql).toMatch(/AS "issue_NEGATIVE_WALLET"/);
    expect(page.total).toBe(2);
    expect(page.counts.attention).toBe(3);
    expect(page.issueCounts).toMatchObject({ STUCK_TRIP: 1, OPEN_TICKETS: 2, OPEN_SOS: 0 });
  });

  it('keeps unknown issue codes out of the query', () => {
    expect(parseRiderQuery({ view: 'attention', issue: 'OPEN_SOS,DROP TABLE,low_rating' }).issues).toEqual(['OPEN_SOS']);
  });

  it('lists issues on every row and on one rider', async () => {
    const issues = [{ code: 'UNPAID_FARE', severity: 'warning', value: 1 }];
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, issues }, { id: ID }] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    const page = await RiderListRepository.findPage(parseRiderQuery({}));
    expect(page.riders.map((r) => r.issues)).toEqual([issues, []]);
    expect(mockQuery.mock.calls[0][0]).toMatch(/ri\.issues/);
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, issues }] });
    expect((await RiderListRepository.findOne(ID))!.issues).toEqual(issues);
  });

  it('stats count riders who need attention', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ total: 5, attention: 2 }] });
    expect((await RiderListRepository.getStats()).attention).toBe(2);
    expect(mockQuery.mock.calls[0][0]).toMatch(/CROSS JOIN LATERAL/);
  });

  it('treats 0 ratings as "not rated"', async () => {
    await RiderListRepository.findOne(ID);
    expect(mockQuery.mock.calls[0][0]).toMatch(/AVG\(NULLIF\(t\.user_rating, 0\)\)/);
  });

  it('findOne skips the database for a malformed id', async () => {
    expect(await RiderListRepository.findOne("1' OR '1'='1")).toBeNull();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('UserManagementController riders', () => {
  it('GET /users/riders returns the page, counts and paging', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, completed_trips: 2 }] }).mockResolvedValueOnce({ rows: [countsDbRow] });
    const out = await call(Ctl.getRiders, { query: { view: 'restricted', page: '1', limit: '10' } });
    expect(out.status).toBe(200);
    expect(out.json.data.pagination).toEqual({ page: 1, limit: 10, total: 2 });
    expect(out.json.data.counts).toEqual(countsRow);
    expect(out.json.data.riders).toHaveLength(1);
  });

  it('GET /users/riders passes database errors on', async () => {
    mockQuery.mockRejectedValue(new Error('db down'));
    const out = await call(Ctl.getRiders, {});
    expect((out.error as Error).message).toBe('db down');
  });

  it('GET /users/riders/:id is 404 for unknown and malformed ids', async () => {
    expect((await call(Ctl.getRider, { params: { id: ID } })).status).toBe(404);
    expect((await call(Ctl.getRider, { params: { id: 'nope' } })).status).toBe(404);
  });

  it('GET /users/riders/:id returns the rider', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, status: 'suspended', completed_trips: 1 }] });
    const out = await call(Ctl.getRider, { params: { id: ID } });
    expect(out.status).toBe(200);
    expect(out.json.data).toMatchObject({ id: ID, status: 'suspended', total_trips: 1 });
  });

  it('GET /users/riders/stats maps the totals', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ total: 9, active: 6, on_trip: 1, restricted: 2, new_last_30_days: 3, rode_last_30_days: 4 }],
    });
    const out = await call(Ctl.getRiderStats, {});
    expect(out.json.data).toEqual({ total: 9, active: 6, onTrip: 1, restricted: 2, newLast30Days: 3, rodeLast30Days: 4 });
  });

  it('export writes a defused CSV with a percentage cancel rate', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          user_code: 'VDU-1',
          name: '=cmd()',
          phone_number: '+91 98400 11507',
          email: 'a@b.c',
          status: 'active',
          status_note: 'said "no", twice',
          on_trip: true,
          completed_trips: 3,
          booked_trips: 4,
          rider_cancellations: 1,
          cancel_rate: 0.25,
          rating: 4.5,
          total_spent: 1200.5,
          wallet_balance: -20,
          last_ride_at: '2026-12-01',
          joined_at: '2026-01-01',
          issues: [
            { code: 'STUCK_TRIP', severity: 'critical', value: 1, trip_code: 'T2Dtrip-1', trip_status: 'DAY_HALT' },
            { code: 'OPEN_TICKETS', severity: 'warning', value: 2 },
          ],
        },
      ],
    });
    const out = await call(Ctl.exportRiders, { query: { view: 'all' } });
    expect(out.status).toBe(200);
    expect(out.headers['X-Export-Rows']).toBe('1');
    expect(out.headers['X-Export-Truncated']).toBe('false');
    const [header, row] = String(out.json).replace(/^\uFEFF/, '').split(/\r?\n/);
    expect(header.split(',')[0]).toBe('Rider ID');
    expect(row).toBe(
      `VDU-1,'=cmd(),+91 98400 11507,a@b.c,active,"said ""no"", twice",Yes,3,4,1,25%,4.5,1200.5,-20,2026-12-01,2026-01-01,Trip T2Dtrip-1 stuck in day halt; 2 open support tickets`
    );
  });

  it('export reports truncation past the row cap', async () => {
    mockQuery.mockResolvedValueOnce({ rows: Array.from({ length: 10_001 }, () => ({ status: 'active' })) });
    const out = await call(Ctl.exportRiders, {});
    expect(out.headers['X-Export-Rows']).toBe('10000');
    expect(out.headers['X-Export-Truncated']).toBe('10000');
  });
});

describe('csvDocument', () => {
  it('starts with a BOM and joins rows with CRLF', () => {
    const doc = csvDocument<{ a: string }>([['A', (r) => r.a]], [{ a: 'x' }, { a: 'y,z' }]);
    expect(doc).toBe('\uFEFFA\r\nx\r\n"y,z"');
  });
});
