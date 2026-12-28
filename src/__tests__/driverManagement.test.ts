declare const jest: any;

/*
 * Driver management (fleet list, account actions, notes, compliance): request parsing, the SQL the
 * fleet queries send, and the service/controller rules. The database, Redis and the bus to the user
 * API are mocked; the real SQL is exercised by integration/driverCompliance.pg.test.ts.
 */

const mockQuery = jest.fn();
const mockRedis = { smembers: jest.fn(), sismember: jest.fn(), hget: jest.fn() };
const mockNotify = jest.fn();

jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));
jest.mock('../shared/redis', () => ({ getRedisClient: () => mockRedis }));
jest.mock('../shared/eventBus', () => ({ notifyUserBackend: (...a: any[]) => mockNotify(...a) }));

import { csvCell, DriverManagementController as Ctl, parseFleetQuery } from '../modules/driver-management/driverManagement.controller';
import { DriverFleetRepository } from '../modules/driver-management/driverFleet.repository';
import { DriverAdminService } from '../modules/driver-management/driverAdmin.service';
import { ISSUE_CODES, parseExpiryInput } from '../modules/driver-management/driverCompliance';

const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = '11111111-2222-4333-8444-666666666666';

/** it.each, which this repo's jest typings don't declare. */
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

/** Calls a controller handler with a fake req/res; resolves with what it sent. */
async function call(handler: any, req: { params?: any; body?: any; query?: any; user?: any }) {
  const out: { status: number; json: any; error: unknown } = { status: 0, json: null, error: null };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
    setHeader: () => res,
    send: (b: any) => ((out.json = b), res),
  };
  await handler({ params: {}, body: {}, query: {}, ...req }, res, (e: unknown) => (out.error = e));
  return out;
}

const countsRow = (over: Record<string, number> = {}) => ({
  all: 10,
  active: 8,
  online: 2,
  restricted: 2,
  attention: 4,
  attention_view: 4,
  ...Object.fromEntries(ISSUE_CODES.map((c) => [`issue_${c}`, 1])),
  ...over,
});

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
  mockRedis.smembers.mockReset().mockResolvedValue([ID]);
  mockRedis.sismember.mockReset().mockResolvedValue(0);
  mockRedis.hget.mockReset().mockResolvedValue(null);
  mockNotify.mockReset();
});

describe('parseFleetQuery', () => {
  it('falls back to safe defaults', () => {
    const q = parseFleetQuery({});
    expect(q).toMatchObject({ page: 1, limit: 15, view: 'all', statuses: [], issues: [], sort: 'joined', order: 'desc' });
  });

  it('accepts the Needs attention view and only known issue codes', () => {
    const q = parseFleetQuery({ view: 'attention', issue: "DOC_EXPIRED,nope,OPEN_SOS,'; drop table drivers;--" });
    expect(q.view).toBe('attention');
    expect(q.issues).toEqual(['DOC_EXPIRED', 'OPEN_SOS']);
  });

  it('drops unknown views, statuses and sources, and bad dates', () => {
    const q = parseFleetQuery({ view: 'everything', status: 'active,deleted', source: 'app,fax', joined_from: '2026-13-99x', joined_to: '2026-12-01' });
    expect(q.view).toBe('all');
    expect(q.statuses).toEqual(['active']);
    expect(q.sources).toEqual(['app']);
    expect(q.joinedFrom).toBeUndefined();
    expect(q.joinedTo).toBe('2026-12-01');
  });

  it('clamps paging and treats a full 0–5 rating range as no filter', () => {
    const q = parseFleetQuery({ page: '-3', limit: '100000', rating_min: '0', rating_max: '5' });
    expect(q.page).toBe(1);
    expect(q.limit).toBeLessThanOrEqual(100);
    expect(q.ratingMin).toBeUndefined();
    expect(q.ratingMax).toBeUndefined();
    expect(parseFleetQuery({ rating_min: '9' }).ratingMin).toBe(5);
  });

  it('caps search length', () => {
    expect(parseFleetQuery({ search: `  ${'x'.repeat(300)}  ` }).search).toHaveLength(100);
  });
});

describe('csvCell', () => {
  it('defuses spreadsheet formulas but leaves numbers and phone numbers alone', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('+919876543210')).toBe('+919876543210');
    expect(csvCell('-12.5')).toBe('-12.5');
    expect(csvCell(42)).toBe('42');
  });

  it('quotes commas, quotes and new lines; blanks null', () => {
    expect(csvCell('a, "b"')).toBe('"a, ""b"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });
});

describe('parseExpiryInput', () => {
  it('accepts real dates and null/empty (clear)', () => {
    expect(parseExpiryInput('2030-05-12')).toBe('2030-05-12');
    expect(parseExpiryInput('2028-02-29')).toBe('2028-02-29');
    expect(parseExpiryInput(null)).toBeNull();
    expect(parseExpiryInput('')).toBeNull();
  });

  each<unknown>([undefined, 5, '2030-02-30', '2027-02-29', '1999-12-31', '2101-01-01', '12/05/2030', '2030-5-1', '2030-05-12T00:00'], 'rejects %p', (v) =>
    expect(parseExpiryInput(v)).toBeUndefined()
  );
});

describe('fleet SQL', () => {
  const variants: Record<string, unknown>[] = [
    {},
    { view: 'active' },
    { view: 'online' },
    { view: 'restricted' },
    { view: 'attention' },
    { view: 'attention', issue: 'DOC_EXPIRED,LOW_RATING' },
    // An issue filter outside Needs attention must not leave an unused parameter.
    { view: 'all', issue: 'DOC_EXPIRED' },
    { view: 'online', issue: 'OPEN_SOS', search: 'ravi' },
    {
      view: 'attention',
      issue: 'DOC_MISSING',
      search: '50%_off\\',
      status: 'active,suspended',
      source: 'offline',
      plan: 'Gold',
      city: 'Chennai',
      rating_min: '1',
      rating_max: '4',
      joined_from: '2026-01-01',
      joined_to: '2026-12-31',
      sort: 'wallet',
      order: 'asc',
    },
  ];

  each(variants, 'findPage binds exactly the parameters it uses: %p', async (raw) => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow()] });
    await DriverFleetRepository.findPage(parseFleetQuery(raw));
    expect(mockQuery).toHaveBeenCalledTimes(2);
    for (const [sql, params] of mockQuery.mock.calls) expectParamsMatch(sql, params);
  });

  each(variants, 'findForExport binds exactly the parameters it uses: %p', async (raw) => {
    await DriverFleetRepository.findForExport(parseFleetQuery(raw));
    const [sql, params] = mockQuery.mock.calls[0];
    expectParamsMatch(sql, params);
  });

  it('escapes LIKE wildcards in the search term', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow()] });
    await DriverFleetRepository.findPage(parseFleetQuery({ search: '50%_off\\' }));
    expect(mockQuery.mock.calls[0][1]).toContain('%50\\%\\_off\\\\%');
  });

  it('an issue filter narrows the list total but not the tab count', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow({ attention: 4, attention_view: 1 })] });
    const r = await DriverFleetRepository.findPage(parseFleetQuery({ view: 'attention', issue: 'OPEN_SOS' }));
    expect(r.total).toBe(1);
    expect(r.counts.attention).toBe(4);
    expect(r.issueCounts.OPEN_SOS).toBe(1);
    expect(Object.keys(r.issueCounts).sort()).toEqual([...ISSUE_CODES].sort());
  });

  it('other views report their own count as the total', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow()] });
    const r = await DriverFleetRepository.findPage(parseFleetQuery({ view: 'restricted' }));
    expect(r.total).toBe(2);
  });

  it('still lists drivers when Redis is down, and says live data is unavailable', async () => {
    mockRedis.smembers.mockRejectedValue(new Error('ECONNREFUSED'));
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow()] });
    const r = await DriverFleetRepository.findPage(parseFleetQuery({ view: 'online' }));
    expect(r.liveAvailable).toBe(false);
    expect(mockQuery.mock.calls[0][1]).toContainEqual([]);
  });

  it('an unknown sort falls back to newest first', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [countsRow()] });
    await DriverFleetRepository.findPage(parseFleetQuery({ sort: 'd.id; DROP TABLE drivers' }));
    expect(mockQuery.mock.calls[0][0]).toMatch(/ORDER BY d\.created_at DESC/);
    expect(mockQuery.mock.calls[0][0]).not.toMatch(/DROP TABLE/);
  });
});

describe('DriverAdminService.forceOffline', () => {
  it('does nothing for a driver who is not online', async () => {
    expect(await DriverAdminService.forceOffline(ID, null, { id: 'a1', role: 'admin' })).toBe('not_online');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  each(['ON_RIDE', 'ARRIVING_PICKUP'], 'refuses while the driver is %s', async (ride) => {
    mockRedis.sismember.mockResolvedValue(1);
    mockRedis.hget.mockResolvedValue(ride);
    expect(await DriverAdminService.forceOffline(ID, null, { id: 'a1' })).toBe('on_ride');
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('asks the user API to take an idle driver offline and records it', async () => {
    mockRedis.sismember.mockResolvedValue(1);
    mockRedis.hget.mockResolvedValue('AVAILABLE');
    expect(await DriverAdminService.forceOffline(ID, 'Shift over', { id: 'a1', role: 'admin' })).toBe('requested');
    expect(mockNotify).toHaveBeenCalledWith('FORCE_DRIVER_OFFLINE', { driverId: ID, reason: 'Shift over' });
    expect(mockQuery.mock.calls.some(([sql]: [string]) => /INSERT INTO driver_status_history/.test(sql))).toBe(true);
  });

  it('skips the history row when the caller records it itself', async () => {
    mockRedis.sismember.mockResolvedValue(1);
    await DriverAdminService.forceOffline(ID, null, {}, { record: false });
    expect(mockQuery.mock.calls.some(([sql]: [string]) => /INSERT INTO driver_status_history/.test(sql))).toBe(false);
  });
});

describe('DriverAdminService.changeStatus', () => {
  const withDriver = (status = 'active') =>
    mockQuery.mockImplementation(async (sql: string) => {
      if (/SELECT status::text AS status FROM drivers/.test(sql)) return { rows: [{ status }] };
      if (/SELECT t2d_id FROM drivers/.test(sql)) return { rows: [{ t2d_id: 'VDD0150' }] };
      // SELECT * (stage check on activation): an onboarded driver.
      return { rows: [{ id: ID, status, onboarding_status: 'ONBOARDING_COMPLETED' }] };
    });

  it('404s for a driver that does not exist', async () => {
    await expect(DriverAdminService.changeStatus(ID, 'suspended', 'x', {})).rejects.toMatchObject({ statusCode: 404 });
  });

  it('tells the app and takes a suspended driver offline', async () => {
    withDriver('active');
    mockRedis.sismember.mockResolvedValue(1);
    const r = await DriverAdminService.changeStatus(ID, 'suspended', 'Complaint review', { id: 'a1' });
    expect(r).toEqual({ driverId: ID, changed: true, offline: 'requested' });
    expect(mockNotify).toHaveBeenCalledWith('ACCOUNT_STATUS_UPDATE', expect.objectContaining({ driverId: ID, vdriveId: 'VDD0150', status: 'suspended' }));
    expect(mockNotify).toHaveBeenCalledWith('FORCE_DRIVER_OFFLINE', expect.objectContaining({ driverId: ID }));
  });

  it('does not take an activated driver offline', async () => {
    withDriver('suspended');
    mockRedis.sismember.mockResolvedValue(1);
    const r = await DriverAdminService.changeStatus(ID, 'active', null, {});
    expect(r.offline).toBeNull();
    expect(mockNotify).not.toHaveBeenCalledWith('FORCE_DRIVER_OFFLINE', expect.anything());
  });

  it('refuses to activate a driver who has not finished onboarding', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/SELECT status::text AS status FROM drivers/.test(sql)) return { rows: [{ status: 'inactive' }] };
      if (/SELECT \* FROM drivers/.test(sql)) return { rows: [{ id: ID, status: 'inactive', onboarding_status: 'DOCS_SUBMITTED' }] };
      return { rows: [] };
    });
    await expect(DriverAdminService.changeStatus(ID, 'active', null, {})).rejects.toMatchObject({ statusCode: 400 });
    expect(mockNotify).not.toHaveBeenCalled();
    expect(mockQuery.mock.calls.some(([sql]: [string]) => /UPDATE drivers SET status/.test(sql))).toBe(false);
  });

  it('keeps the status change when the history row fails', async () => {
    withDriver('active');
    const base = mockQuery.getMockImplementation();
    mockQuery.mockImplementation(async (sql: string, p: unknown[]) => {
      if (/INSERT INTO driver_status_history/.test(sql)) throw new Error('disk full');
      return base(sql, p);
    });
    await expect(DriverAdminService.changeStatus(ID, 'inactive', 'Left', {})).resolves.toMatchObject({ changed: true });
    expect(mockNotify).toHaveBeenCalledWith('ACCOUNT_STATUS_UPDATE', expect.anything());
  });

  it('bulk: one failure does not stop the rest', async () => {
    mockQuery.mockImplementation(async (sql: string, p: unknown[]) => {
      if (/SELECT status::text AS status FROM drivers/.test(sql)) return { rows: p[0] === ID2 ? [] : [{ status: 'active' }] };
      return { rows: [] };
    });
    const r = await DriverAdminService.bulkChangeStatus([ID, ID2], 'inactive', 'Left', {});
    expect(r.map((x) => x.ok)).toEqual([true, false]);
    expect(r[1].error).toMatch(/not found/i);
  });
});

describe('controller rules', () => {
  it('bulk status: needs drivers, a known status, a reason for restrictive ones, and at most 100', async () => {
    expect((await call(Ctl.bulkChangeStatus, { body: { driverIds: [], status: 'active' } })).status).toBe(400);
    expect((await call(Ctl.bulkChangeStatus, { body: { driverIds: [ID], status: 'deleted' } })).status).toBe(400);
    expect((await call(Ctl.bulkChangeStatus, { body: { driverIds: [ID], status: 'suspended', reason: ' x ' } })).status).toBe(400);
    expect((await call(Ctl.bulkChangeStatus, { body: { driverIds: [ID], status: 'blocked', reason: 'y'.repeat(501) } })).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    expect((await call(Ctl.bulkChangeStatus, { body: { driverIds: many, status: 'active' } })).status).toBe(400);
  });

  it('bulk status: duplicates count once', async () => {
    mockQuery.mockImplementation(async (sql: string) =>
      /SELECT status::text AS status FROM drivers/.test(sql) ? { rows: [{ status: 'inactive' }] } : { rows: [] }
    );
    const r = await call(Ctl.bulkChangeStatus, { body: { driverIds: [ID, ID, ID], status: 'active' } });
    expect(r.status).toBe(200);
    expect(r.json.data.results).toHaveLength(1);
  });

  it('force offline: 409 with a code when offline or on a ride, 202 when requested', async () => {
    expect((await call(Ctl.forceOffline, { params: { id: ID } })).json.code).toBe('NOT_ONLINE');
    mockRedis.sismember.mockResolvedValue(1);
    mockRedis.hget.mockResolvedValue('ON_RIDE');
    const busy = await call(Ctl.forceOffline, { params: { id: ID } });
    expect([busy.status, busy.json.code]).toEqual([409, 'ON_RIDE']);
    mockRedis.hget.mockResolvedValue(null);
    expect((await call(Ctl.forceOffline, { params: { id: ID } })).status).toBe(202);
  });

  describe('deleting a note', () => {
    const NOTE = '22222222-3333-4444-8555-666666666666';
    const note = { id: NOTE, driver_id: ID, author_id: 'author', body: 'x' };
    const withNote = (found: boolean) =>
      mockQuery.mockImplementation(async (sql: string) => (/FROM driver_admin_notes/.test(sql) && found ? { rows: [note] } : { rows: [] }));

    it('404 for a malformed note id, without a database error', async () => {
      withNote(true);
      const r = await call(Ctl.deleteDriverNote, { params: { id: ID, noteId: 'n1' }, user: { id: 'author' } });
      expect([r.status, r.error]).toEqual([404, null]);
    });
    it('404 when the note is not there', async () => {
      withNote(false);
      expect((await call(Ctl.deleteDriverNote, { params: { id: ID, noteId: NOTE }, user: { id: 'author' } })).status).toBe(404);
    });
    it("403 for someone else's note", async () => {
      withNote(true);
      expect((await call(Ctl.deleteDriverNote, { params: { id: ID, noteId: NOTE }, user: { id: 'other', role: 'admin' } })).status).toBe(403);
    });
    each([{ id: 'author', role: 'admin' }, { id: 'boss', role: 'super_admin' }], 'allowed for %s', async (user) => {
      withNote(true);
      expect((await call(Ctl.deleteDriverNote, { params: { id: ID, noteId: NOTE }, user })).status).toBe(200);
    });
  });

  it('document expiry: 400 for a bad date, 404 for a document of another driver', async () => {
    expect((await call(Ctl.setDocumentExpiry, { params: { id: ID, documentId: ID2 }, body: { expiry_date: '2030-02-30' } })).status).toBe(400);
    expect((await call(Ctl.setDocumentExpiry, { params: { id: ID, documentId: ID2 }, body: {} })).status).toBe(400);
    // The UPDATE matches on both ids, so a document of another driver updates nothing.
    const r = await call(Ctl.setDocumentExpiry, { params: { id: ID, documentId: ID2 }, body: { expiry_date: '2030-01-01' } });
    expect(r.status).toBe(404);
    const [sql, params] = mockQuery.mock.calls.at(-1);
    expect(sql).toMatch(/WHERE id = \$2 AND driver_id = \$1/);
    expect(params).toEqual([ID, ID2, '2030-01-01']);
  });

  it('compliance / ratings / SOS: 404 for an unknown driver instead of a database error', async () => {
    for (const h of [Ctl.getDriverCompliance, Ctl.getDriverRatings, Ctl.getDriverSos]) {
      const r = await call(h, { params: { id: 'NO-SUCH-T2D' } });
      expect(r.status).toBe(404);
      expect(r.error).toBeNull();
    }
  });

  it('export adds a readable compliance column', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        {
          t2d_id: 'VDD1',
          name: 'A',
          status: 'active',
          online: false,
          joined_at: '2026-01-01',
          compliance: [
            { code: 'DOC_EXPIRED', severity: 'critical', doc_type: 'driving_license', date: '2026-12-01' },
            { code: 'LOW_RATING', severity: 'warning', value: 3.1 },
          ],
        },
      ],
    });
    const r = await call(Ctl.exportFleetDrivers, { query: { view: 'attention' } });
    const [header, row] = String(r.json).trim().split(/\r?\n/);
    expect(header).toMatch(/Compliance issues$/);
    expect(row).toMatch(/driving license expired 2026-12-01; Low rating 3\.1$/);
  });
});
