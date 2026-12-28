declare const jest: any;

/*
 * Rider account actions (status, bulk status, delete, notes, history). The database and the bus
 * to the user API are mocked; queries are told apart by their SQL.
 */

const mockQuery = jest.fn();
const mockNotify = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));
jest.mock('../shared/eventBus', () => ({ notifyUserBackend: (...a: any[]) => mockNotify(...a) }));

import { riderStatusError, UserManagementController as Ctl } from '../modules/user-management/userManagement.controller';
import { RiderAdminService } from '../modules/user-management/riderAdmin.service';

const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = '11111111-2222-4333-8444-666666666666';
const NOTE = '22222222-3333-4444-8555-666666666666';
const ADMIN = { id: '33333333-4444-4555-8666-777777777777', role: 'admin' };

async function call(handler: any, req: { params?: any; body?: any; user?: any }) {
  const out: { status: number; json: any; error: unknown } = { status: 0, json: null, error: null };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
  };
  await handler({ params: {}, body: {}, query: {}, user: ADMIN, ...req }, res, (e: unknown) => (out.error = e));
  return out;
}

/** A fake database: answers by what the SQL is doing. */
function db(opts: { status?: Record<string, string>; onTrip?: string[]; note?: { author_id: string | null } | null } = {}) {
  const status: Record<string, string> = { [ID]: 'active', ...(opts.status || {}) };
  mockQuery.mockImplementation(async (sql: string, params: any[] = []) => {
    if (/CREATE TABLE/.test(sql)) return { rows: [] };
    if (/^SELECT status::text AS status FROM users/.test(sql.trim())) {
      return { rows: status[params[0]] ? [{ status: status[params[0]] }] : [] };
    }
    if (/^UPDATE users SET status/.test(sql.trim())) {
      if (!status[params[0]]) return { rows: [] };
      status[params[0]] = params[1];
      return { rows: [{ status: params[1] }] };
    }
    if (/EXISTS \(\s*SELECT 1 FROM trips/.test(sql)) return { rows: [{ on_trip: (opts.onTrip || []).includes(params[0]) }] };
    if (/FROM rider_admin_notes\s+WHERE id = \$1/.test(sql)) {
      return { rows: opts.note === null || !opts.note ? [] : [{ id: NOTE, user_id: ID, body: 'x', ...opts.note }] };
    }
    if (/INSERT INTO rider_admin_notes/.test(sql)) return { rows: [{ id: NOTE, user_id: ID, body: params[1], author_id: params[2] }] };
    return { rows: [] };
  });
  return status;
}

const sqlCalls = (re: RegExp) => mockQuery.mock.calls.filter(([sql]: [string]) => re.test(sql));

beforeEach(() => {
  mockQuery.mockReset();
  mockNotify.mockReset();
});

describe('riderStatusError', () => {
  it('needs a known status', () => {
    expect(riderStatusError('deleted', 'x')).toMatch(/Status must be one of/);
    expect(riderStatusError('pending_verification', 'xyz')).toMatch(/Status must be one of/);
  });
  it('needs a reason to restrict, not to activate', () => {
    for (const s of ['inactive', 'suspended', 'blocked']) expect(riderStatusError(s, ' ab ')).toMatch(/reason/);
    expect(riderStatusError('active', '')).toBeNull();
    expect(riderStatusError('blocked', 'Abusive to driver')).toBeNull();
    expect(riderStatusError('blocked', 'x'.repeat(501))).toMatch(/500/);
  });
});

describe('RiderAdminService.changeStatus', () => {
  it('sets the status with the reason, records history and tells the app', async () => {
    const status = db();
    const r = await RiderAdminService.changeStatus(ID, 'suspended', ' Repeated no-shows ', ADMIN);
    expect(r).toEqual({ userId: ID, changed: true, onTrip: false });
    expect(status[ID]).toBe('suspended');
    expect(sqlCalls(/^\s*UPDATE users SET status/)[0][1]).toEqual([ID, 'suspended', 'Repeated no-shows']);
    const [, hist] = sqlCalls(/INSERT INTO rider_status_history/)[0];
    expect(hist).toEqual([ID, 'status_change', 'active', 'suspended', 'Repeated no-shows', ADMIN.id, 'admin']);
    expect(mockNotify).toHaveBeenCalledWith('RIDER_ACCOUNT_STATUS_UPDATE', { userId: ID, status: 'suspended', reason: 'Repeated no-shows' });
  });

  it('clears the reason shown in the app when activating', async () => {
    db({ status: { [ID]: 'blocked' } });
    await RiderAdminService.changeStatus(ID, 'active', 'Appeal accepted', ADMIN);
    expect(sqlCalls(/^\s*UPDATE users SET status/)[0][1]).toEqual([ID, 'active', null]);
    // The history still keeps why.
    expect(sqlCalls(/INSERT INTO rider_status_history/)[0][1][4]).toBe('Appeal accepted');
  });

  it('reports a trip under way', async () => {
    db({ onTrip: [ID] });
    expect((await RiderAdminService.changeStatus(ID, 'blocked', 'Abusive', ADMIN)).onTrip).toBe(true);
  });

  it('is a 404 for a missing, deleted or malformed rider, with nothing written', async () => {
    db();
    for (const id of [ID2, 'nope']) {
      await expect(RiderAdminService.changeStatus(id, 'blocked', 'x y z', ADMIN)).rejects.toMatchObject({ statusCode: 404 });
    }
    expect(sqlCalls(/UPDATE users/)).toHaveLength(0);
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('keeps the change when the history insert fails', async () => {
    const status = db();
    const base = mockQuery.getMockImplementation();
    mockQuery.mockImplementation((sql: string, p: any[]) =>
      /INSERT INTO rider_status_history/.test(sql) ? Promise.reject(new Error('disk full')) : base(sql, p)
    );
    await expect(RiderAdminService.changeStatus(ID, 'blocked', 'Abusive', ADMIN)).resolves.toMatchObject({ changed: true });
    expect(status[ID]).toBe('blocked');
    expect(mockNotify).toHaveBeenCalled();
  });

  it('stores a non-UUID actor as null', async () => {
    db();
    await RiderAdminService.changeStatus(ID, 'inactive', 'Asked to pause', { id: 'system', role: null });
    expect(sqlCalls(/INSERT INTO rider_status_history/)[0][1][5]).toBeNull();
  });
});

describe('RiderAdminService.deleteRider', () => {
  it('marks the account deleted and records it', async () => {
    const status = db();
    await RiderAdminService.deleteRider(ID, 'Asked to be removed', ADMIN);
    expect(status[ID]).toBe('deleted');
    expect(sqlCalls(/INSERT INTO rider_status_history/)[0][1].slice(0, 5)).toEqual([ID, 'deleted', 'active', 'deleted', 'Asked to be removed']);
  });

  it('refuses while a trip is under way', async () => {
    const status = db({ onTrip: [ID] });
    await expect(RiderAdminService.deleteRider(ID, null, ADMIN)).rejects.toMatchObject({ statusCode: 409, code: 'RIDER_ON_TRIP' });
    expect(status[ID]).toBe('active');
  });
});

describe('controller', () => {
  it('PATCH status validates, then returns the fresh rider', async () => {
    db();
    expect((await call(Ctl.changeRiderStatus, { params: { id: ID }, body: { status: 'blocked' } })).status).toBe(400);
    const out = await call(Ctl.changeRiderStatus, { params: { id: ID }, body: { status: 'blocked', reason: 'Abusive to driver' } });
    expect(out.status).toBe(200);
    expect(out.json.data).toMatchObject({ changed: true, onTrip: false });
  });

  it('PATCH status is a 404 for an unknown rider', async () => {
    db();
    const out = await call(Ctl.changeRiderStatus, { params: { id: ID2 }, body: { status: 'active' } });
    expect(out.status).toBe(404);
  });

  it('bulk status dedupes, caps and reports partial failures', async () => {
    db();
    expect((await call(Ctl.bulkChangeRiderStatus, { body: { riderIds: [], status: 'active' } })).status).toBe(400);
    expect((await call(Ctl.bulkChangeRiderStatus, { body: { riderIds: ['  ', 7], status: 'active' } })).status).toBe(400);
    const tooMany = Array.from({ length: 101 }, (_, i) => `id-${i}`);
    expect((await call(Ctl.bulkChangeRiderStatus, { body: { riderIds: tooMany, status: 'active' } })).status).toBe(400);
    const out = await call(Ctl.bulkChangeRiderStatus, {
      body: { riderIds: [ID, ` ${ID} `, ID2], status: 'suspended', reason: 'Fraud review' },
    });
    expect(out.status).toBe(200);
    expect(out.json.success).toBe(false);
    expect(out.json.data.results).toEqual([
      { id: ID, ok: true, onTrip: false },
      { id: ID2, ok: false, error: 'Rider not found' },
    ]);
  });

  it('DELETE refuses a rider on a trip with 409, and deletes otherwise', async () => {
    db({ onTrip: [ID] });
    expect((await call(Ctl.deleteUser, { params: { id: ID } })).status).toBe(409);
    db();
    expect((await call(Ctl.deleteUser, { params: { id: ID }, body: { reason: 'GDPR request' } })).status).toBe(200);
  });

  it('notes: add validates and needs the rider; delete is the author or a super admin', async () => {
    db();
    expect((await call(Ctl.addRiderNote, { params: { id: ID }, body: { body: '  ' } })).status).toBe(400);
    expect((await call(Ctl.addRiderNote, { params: { id: ID }, body: { body: 'x'.repeat(2001) } })).status).toBe(400);
    expect((await call(Ctl.addRiderNote, { params: { id: ID2 }, body: { body: 'hi' } })).status).toBe(404);
    const added = await call(Ctl.addRiderNote, { params: { id: ID }, body: { body: ' Called about no-shows ' } });
    expect(added.status).toBe(201);
    expect(added.json.data.body).toBe('Called about no-shows');

    db({ note: { author_id: 'someone-else' } });
    expect((await call(Ctl.deleteRiderNote, { params: { id: ID, noteId: NOTE } })).status).toBe(403);
    expect((await call(Ctl.deleteRiderNote, { params: { id: ID, noteId: NOTE }, user: { id: 'x', role: 'super_admin' } })).status).toBe(200);
    db({ note: { author_id: ADMIN.id } });
    expect((await call(Ctl.deleteRiderNote, { params: { id: ID, noteId: NOTE } })).status).toBe(200);
    db({ note: null });
    expect((await call(Ctl.deleteRiderNote, { params: { id: ID, noteId: NOTE } })).status).toBe(404);
    expect((await call(Ctl.deleteRiderNote, { params: { id: 'bad', noteId: NOTE } })).status).toBe(404);
  });

  it('history and notes lists are 404 for a malformed id', async () => {
    db();
    expect((await call(Ctl.getRiderHistory, { params: { id: 'x' } })).status).toBe(404);
    expect((await call(Ctl.getRiderNotes, { params: { id: 'x' } })).status).toBe(404);
    expect((await call(Ctl.getRiderHistory, { params: { id: ID } })).status).toBe(200);
  });
});
