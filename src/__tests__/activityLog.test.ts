declare const jest: any;

import { EventEmitter } from 'events';

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { findRule } from '../modules/activity-log/activity.catalog';
import { activityRecorder } from '../modules/activity-log/activity.recorder';
import { csvCell, parseFilters } from '../modules/activity-log/activity.controller';
import { cleanIp, diff, redactBody } from '../modules/activity-log/activity.util';

const ADMIN = '11111111-1111-4111-8111-111111111111';
const DRIVER = '22222222-2222-4222-8222-222222222222';

const flush = () => new Promise((r) => setImmediate(r));

/** Runs a request through the recorder: snapshot → handler (sends `status` + `payload`) → finish. */
async function run(opts: {
  method: string;
  path: string;
  body?: any;
  status?: number;
  payload?: any;
  user?: boolean;
  activityModule?: string;
}) {
  const req: any = {
    method: opts.method,
    path: opts.path,
    originalUrl: `/api${opts.path}?x=1`,
    body: opts.body ?? {},
    ip: '::ffff:10.0.0.7',
    requestId: 'req-1',
    user: opts.user === false ? undefined : { id: ADMIN, role: 'super_admin' },
    activityModule: opts.activityModule,
    get: (h: string) => (h.toLowerCase() === 'user-agent' ? 'jest' : undefined),
  };
  const res: any = new EventEmitter();
  res.statusCode = 200;
  res.json = (p: any) => p;
  await new Promise<void>((resolve) => activityRecorder(req, res, () => resolve()));
  res.statusCode = opts.status ?? 200;
  res.json(opts.payload ?? { success: true });
  res.emit('finish');
  for (let i = 0; i < 5; i++) await flush();
}

const inserts = () =>
  mockQuery.mock.calls
    .filter(([sql]: [string]) => /INSERT INTO admin_audit_logs/.test(sql))
    .map(([, p]: [string, any[]]) => ({
      adminId: p[0],
      action: p[1],
      module: p[2],
      entityType: p[3],
      entityId: p[4],
      entityLabel: p[5],
      summary: p[6],
      before: p[7] ? JSON.parse(p[7]) : null,
      after: p[8] ? JSON.parse(p[8]) : null,
      reason: p[9],
      ip: p[10],
      metadata: p[12] ? JSON.parse(p[12]) : null,
    }));

/** Snapshot reads return `before` on the first call and `after` on the second. */
function snapshots(...answers: any[][]) {
  let i = 0;
  mockQuery.mockImplementation(async (sql: string) => {
    if (/INSERT INTO admin_audit_logs/.test(sql)) return { rows: [] };
    return { rows: answers[Math.min(i++, answers.length - 1)] || [] };
  });
}

const driver = (status: string) => ({ id: DRIVER, status, full_name: 'Ravi Kumar', t2d_id: 'T2D0042', _label: 'Ravi Kumar (T2D0042)' });

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

describe('activity log helpers', () => {
  it('masks secrets at any depth and keeps the rest', () => {
    const out = redactBody({ name: 'A', password: 'Hunter2!', nested: { otp: '123456', wallet_pin: '0000', keep: 1 }, apiKey: 'k' }) as any;
    expect(out).toEqual({ name: 'A', password: '[redacted]', nested: { otp: '[redacted]', wallet_pin: '[redacted]', keep: 1 }, apiKey: '[redacted]' });
  });

  it('cuts very large bodies down to their keys', () => {
    const big = { rows: Array.from({ length: 49 }, () => 'x'.repeat(400)), note: 'y' };
    expect(redactBody(big)).toEqual({ truncated: true, keys: ['rows', 'note'], length: undefined });
    expect(redactBody({})).toBeNull();
  });

  it('diffs only the fields that changed, ignoring labels', () => {
    expect(diff({ status: 'active', name: 'A', _label: 'x' }, { status: 'blocked', name: 'A', _label: 'y' })).toEqual({
      before: { status: 'active' },
      after: { status: 'blocked' },
    });
    expect(diff({ a: 1 }, { a: 1 })).toBeNull();
  });

  it('keeps only IPs Postgres accepts', () => {
    expect(cleanIp('::ffff:10.0.0.7')).toBe('::ffff:10.0.0.7');
    expect(cleanIp('10.0.0.7, 1.2.3.4')).toBeNull();
  });

  it('never lets a CSV cell run as a formula', () => {
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(null)).toBe('""');
  });

  it('ignores malformed filters', () => {
    const f = parseFilters({ page: '-1', limit: '999', adminId: 'nope', module: 'drivers; DROP', from: '2026-13-45', to: '2026-12-31', action: 'ALL', sensitive: 'true' });
    expect(f).toMatchObject({ page: 1, limit: 100, adminId: undefined, module: undefined, from: undefined, to: '2026-12-31', action: undefined, sensitive: true });
  });

  it('matches routes, with reads and finance left out', () => {
    expect(findRule('PATCH', `/drivers/${DRIVER}`)?.rule.entity).toBe('driver');
    expect(findRule('POST', '/drivers/search')?.rule.skip).toBe(true);
    expect(findRule('POST', '/drivers/bulk/status')?.rule.bulk).toBeDefined();
    expect(findRule('GET', `/drivers/${DRIVER}`)).toBeNull();
  });
});

describe('activity recorder', () => {
  it('records a driver block with who, before/after, reason and a readable summary', async () => {
    snapshots([driver('active')], [driver('blocked')]);
    await run({ method: 'PATCH', path: `/drivers/${DRIVER}`, body: { status: 'blocked', status_reason: 'Fake documents' } });
    const [row] = inserts();
    expect(row).toMatchObject({
      adminId: ADMIN,
      action: 'DRIVER_BLOCKED',
      module: 'drivers',
      entityType: 'driver',
      entityId: DRIVER,
      entityLabel: 'Ravi Kumar (T2D0042)',
      summary: 'Blocked driver Ravi Kumar (T2D0042)',
      before: { status: 'active' },
      after: { status: 'blocked' },
      reason: 'Fake documents',
      ip: '::ffff:10.0.0.7',
    });
    expect(row.metadata).toMatchObject({ method: 'PATCH', path: `/api/drivers/${DRIVER}`, route: '/drivers/:id', status: 200, requestId: 'req-1' });
  });

  it('calls a return from blocked to active a reinstatement', async () => {
    snapshots([driver('blocked')], [driver('active')]);
    await run({ method: 'PATCH', path: `/drivers/${DRIVER}`, body: { status: 'active' } });
    expect(inserts()[0].action).toBe('DRIVER_REINSTATED');
  });

  it('records nothing when the action failed', async () => {
    snapshots([driver('active')]);
    await run({ method: 'PATCH', path: `/drivers/${DRIVER}`, body: { status: 'blocked' }, status: 409 });
    await run({ method: 'POST', path: '/roles', body: { name: 'x' }, payload: { success: false } });
    expect(inserts()).toHaveLength(0);
  });

  it('leaves finance (audited by the booking API), reads and anonymous calls alone', async () => {
    await run({ method: 'POST', path: '/finance/refunds/abc/approve' });
    await run({ method: 'POST', path: '/drivers/search', body: { q: 'x' } });
    await run({ method: 'PATCH', path: `/drivers/${DRIVER}`, body: { status: 'blocked' }, user: false });
    expect(inserts()).toHaveLength(0);
    expect(mockQuery.mock.calls.filter(([sql]: [string]) => !/FROM drivers/.test(sql))).toHaveLength(0);
  });

  it('writes one row per driver that actually changed in a bulk action', async () => {
    const d2 = '33333333-3333-4333-8333-333333333333';
    snapshots([driver('active'), { ...driver('active'), id: d2, _label: 'Second' }], [driver('suspended'), { ...driver('active'), id: d2, _label: 'Second' }]);
    await run({
      method: 'POST',
      path: '/drivers/bulk/status',
      body: { driverIds: [DRIVER, d2], status: 'suspended', reason: 'Audit' },
      payload: { success: false, data: { results: [{ id: DRIVER, ok: true }, { id: d2, ok: false }] } },
    });
    const rows = inserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'DRIVER_SUSPENDED', entityId: DRIVER, reason: 'Audit' });
    expect(rows[0].metadata.bulk).toEqual({ requested: 2, changed: 1 });
  });

  it('shows added and removed permissions on a role change', async () => {
    const role = (perms: string[]) => ({ id: 'r1', name: 'Ops', permissions: perms, _label: 'Ops' });
    snapshots([role(['drivers.read', 'trips.read'])], [role(['drivers.read', 'drivers.update', 'roles.read'])]);
    await run({ method: 'PUT', path: '/roles/r1/permissions', body: { permissions: [] } });
    const [row] = inserts();
    expect(row.summary).toBe('Changed permissions of role Ops · +2 −1 permissions');
    expect(row.before).toEqual({ permissions: ['drivers.read', 'trips.read'] });
  });

  it('links a document change to its driver', async () => {
    const doc = (status: string) => ({ id: 'doc-1', driver_id: DRIVER, status, _label: 'Driving License · Ravi Kumar' });
    snapshots([doc('pending')], [doc('rejected')]);
    await run({ method: 'PATCH', path: '/drivers/documents/verify/doc-1', body: { status: 'rejected', reason: 'Blurry' } });
    expect(inserts()[0]).toMatchObject({ action: 'DOCUMENT_REJECTED', entityId: 'doc-1', reason: 'Blurry', metadata: { subjectId: DRIVER } });
  });

  it('takes the id of a created record from the response', async () => {
    snapshots([{ id: 'new-role', name: 'Finance', permissions: [], _label: 'Finance' }]);
    await run({ method: 'POST', path: '/roles', body: { name: 'Finance' }, payload: { success: true, data: { id: 'new-role' } } });
    expect(inserts()[0]).toMatchObject({ action: 'ROLE_CREATED', entityId: 'new-role', before: null, after: { id: 'new-role', name: 'Finance', permissions: [] } });
  });

  it('never stores the body of a password route', async () => {
    snapshots([{ id: 'a1', name: 'Asha', _label: 'Asha' }]);
    await run({ method: 'PUT', path: '/admin-users/a1/password', body: { password: 'Hunter2!' } });
    const [row] = inserts();
    expect(row.action).toBe('ADMIN_PASSWORD_SET');
    expect(row.metadata.request).toBeNull();
    expect(JSON.stringify(mockQuery.mock.calls)).not.toContain('Hunter2!');
  });

  it('records routes without a rule generically, under their permission module', async () => {
    await run({ method: 'PUT', path: '/locations/areas/12', body: { name: 'Adyar' }, activityModule: 'settings' });
    expect(inserts()[0]).toMatchObject({
      action: 'SETTINGS_UPDATED',
      module: 'settings',
      entityId: '12',
      summary: 'Settings updated · Settings · PUT /api/locations/areas/12',
    });
  });

  it('does not throw when the log cannot be written', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (/INSERT/.test(sql)) throw new Error('relation does not exist');
      return { rows: [] };
    });
    await expect(run({ method: 'POST', path: '/taxes/create', body: { tax_name: 'GST' } })).resolves.toBeUndefined();
  });
});
