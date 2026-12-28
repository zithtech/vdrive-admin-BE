declare const jest: any;

/*
 * Admin trip actions (POST /trips/:id/actions/...): which actions a trip allows, the reasons
 * they need, what reaches the booking API, and how its refusals come back. The database and
 * the booking API are mocked.
 */

const mockQuery = jest.fn();
const mockAxios = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));
jest.mock('axios', () => ({ __esModule: true, default: (...a: any[]) => mockAxios(...a) }));

import { TripActionsController as Ctl, actionsFor } from '../modules/trip-management/tripActions.controller';
import { cancelOutcome, fareError, reasonError, tripActions } from '../modules/trip-management/tripActions.rules';
import { TRIP_STATUSES } from '../modules/trip-management/tripList.rules';
import { ACTION_LABELS, findRule } from '../modules/activity-log/activity.catalog';

const ID = '11111111-2222-4333-8444-555555555555';
const DRIVER = '22222222-2222-4333-8444-555555555555';
const OTHER = '33333333-2222-4333-8444-555555555555';

const tripRow = (over: Record<string, unknown> = {}) => ({
  trip_id: ID,
  trip_code: 'T2Dtrip-0953',
  trip_status: 'REQUESTED',
  driver_id: null,
  pricing_model: null,
  payment_status: 'PENDING',
  paid_amount: 0,
  total_fare: 300,
  ...over,
});

async function call(handler: any, body: any = {}, id = ID) {
  const out: { status: number; json: any; error: unknown } = { status: 0, json: null, error: null };
  const res: any = {
    status: (s: number) => ((out.status = s), res),
    json: (j: any) => ((out.json = j), res),
  };
  const req = { params: { id }, body, headers: { authorization: 'Bearer admin-token' }, user: { id: 'admin-1' } };
  await handler(req, res, (e: unknown) => (out.error = e));
  return out;
}

const withTrip = (over: Record<string, unknown> = {}) => mockQuery.mockResolvedValueOnce({ rows: [tripRow(over)] });

beforeEach(() => {
  mockQuery.mockReset();
  mockAxios.mockReset();
  mockAxios.mockResolvedValue({ data: { success: true, data: { notifiedCount: 4 } } });
});

describe('tripActions rules', () => {
  it('allows nothing on a finished trip', () => {
    for (const status of ['COMPLETED', 'CANCELLED', 'MID_CANCELLED']) {
      const a = tripActions({ trip_status: status });
      expect(Object.values(a).every((x) => !x.ok && x.why)).toBe(true);
    }
  });

  it('assigns only before a driver accepts, and notifies only while searching', () => {
    expect(tripActions({ trip_status: 'REQUESTED' }).assign.ok).toBe(true);
    expect(tripActions({ trip_status: 'ASSIGNED', driver_id: DRIVER }).assign.ok).toBe(true);
    expect(tripActions({ trip_status: 'ACCEPTED', driver_id: DRIVER }).assign).toMatchObject({ ok: false });
    expect(tripActions({ trip_status: 'REQUESTED' }).notify.ok).toBe(true);
    expect(tripActions({ trip_status: 'ASSIGNED' }).notify.ok).toBe(false);
  });

  it('completes only a started trip, never on a day halt or when priced by time', () => {
    expect(tripActions({ trip_status: 'ARRIVED' }).complete.ok).toBe(false);
    expect(tripActions({ trip_status: 'LIVE' }).complete.ok).toBe(true);
    expect(tripActions({ trip_status: 'WAITING' }).complete.ok).toBe(true);
    expect(tripActions({ trip_status: 'DAY_HALT' }).complete.ok).toBe(false);
    expect(tripActions({ trip_status: 'LIVE', pricing_model: 'time_based' }).complete).toMatchObject({ ok: false, why: expect.stringMatching(/every hour/) });
  });

  it('never lets the fare of a time-priced trip be typed in', () => {
    expect(tripActions({ trip_status: 'LIVE', pricing_model: 'time_based' }).fare.ok).toBe(false);
    expect(tripActions({ trip_status: 'LIVE' }).fare.ok).toBe(true);
  });

  it('can cancel any open trip, in every status', () => {
    for (const s of TRIP_STATUSES.filter((x) => !['COMPLETED', 'CANCELLED', 'MID_CANCELLED'].includes(x))) {
      expect(tripActions({ trip_status: s }).cancel.ok).toBe(true);
    }
  });

  it('checks reasons and fares', () => {
    expect(reasonError('  ab ')).toMatch(/at least 5/);
    expect(reasonError('Driver confirmed by phone')).toBeNull();
    expect(reasonError('x'.repeat(501))).toMatch(/under 500/);
    expect(fareError('abc', 300)).toMatch(/₹0 or more/);
    expect(fareError(-5, 300)).toMatch(/₹0 or more/);
    expect(fareError(300, 300)).toMatch(/already/);
    expect(fareError(250000, 300)).toMatch(/looks wrong/);
    expect(fareError(280.5, 300)).toBeNull();
  });

  it('says what cancelling does to money', () => {
    const shadow = { enforcement_mode: 'SHADOW', admin_review_enabled: true };
    const enforce = { enforcement_mode: 'ENFORCE', admin_review_enabled: false };
    expect(cancelOutcome({ trip_status: 'LIVE' }, shadow)).toMatchObject({ becomes: 'MID_CANCELLED', fee: 'none', refund: 'none' });
    expect(cancelOutcome({ trip_status: 'ACCEPTED', payment_status: 'PAID', paid_amount: 200 }, shadow)).toMatchObject({ becomes: 'CANCELLED', refund: 'manual', paidAmount: 200 });
    expect(cancelOutcome({ trip_status: 'ACCEPTED', payment_status: 'PAID', paid_amount: 200 }, { ...enforce, admin_review_enabled: true }).refund).toBe('review');
    expect(cancelOutcome({ trip_status: 'ACCEPTED', payment_status: 'PAID', paid_amount: 200 }, enforce).refund).toBe('wallet');
  });
});

describe('actions', () => {
  it('404s an unknown or malformed trip without calling the booking API', async () => {
    expect((await call(Ctl.cancel, {}, 'junk')).status).toBe(404);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect((await call(Ctl.cancel, { cancel_reason: 'NO_SHOW' })).status).toBe(404);
    expect(mockAxios).not.toHaveBeenCalled();
  });

  it('refuses an action the trip does not allow now, with the reason', async () => {
    withTrip({ trip_status: 'ACCEPTED', driver_id: DRIVER });
    const out = await call(Ctl.assign, { driver_id: OTHER });
    expect(out.status).toBe(409);
    expect(out.json.message).toMatch(/already accepted/);
    expect(mockAxios).not.toHaveBeenCalled();
  });

  it('assigns through the booking API as this admin', async () => {
    withTrip({ trip_status: 'ASSIGNED', driver_id: DRIVER });
    const out = await call(Ctl.assign, { driver_id: OTHER, note: 'First driver not answering' });
    expect(out.status).toBe(200);
    expect(out.json.message).toMatch(/moved to the new driver/);
    const [cfg] = mockAxios.mock.calls[0];
    expect(cfg).toMatchObject({ method: 'POST', data: { driver_id: OTHER } });
    expect(cfg.url).toMatch(new RegExp(`/api/trips/${ID}/assign$`));
    expect(cfg.headers).toMatchObject({ 'x-admin-id': 'admin-1', Authorization: 'Bearer admin-token' });
  });

  it('will not re-send a trip to the driver who has it', async () => {
    withTrip({ trip_status: 'ASSIGNED', driver_id: DRIVER });
    expect((await call(Ctl.assign, { driver_id: DRIVER })).status).toBe(400);
  });

  it('notifies within an allowed radius only', async () => {
    withTrip();
    expect((await call(Ctl.notify, { radius: 123 })).status).toBe(400);
    withTrip();
    const out = await call(Ctl.notify, { radius: 2000 });
    expect(out.json.message).toBe('Alert sent to 4 drivers nearby.');
  });

  it('changes the fare only with a reason', async () => {
    withTrip({ trip_status: 'LIVE', driver_id: DRIVER });
    expect((await call(Ctl.fare, { total_fare: 250 })).json.message).toMatch(/reason/);
    withTrip({ trip_status: 'LIVE', driver_id: DRIVER });
    const out = await call(Ctl.fare, { total_fare: 250.456, reason: 'Rider charged twice for tolls' });
    expect(out.status).toBe(200);
    expect(mockAxios.mock.calls[0][0]).toMatchObject({ method: 'PATCH', data: { total_fare: 250.46 } });
    expect(mockAxios.mock.calls[0][0].url).toMatch(new RegExp(`/api/trips/update/${ID}$`));
  });

  it('cancels as ADMIN with a known reason; "Other" needs words', async () => {
    withTrip({ trip_status: 'ARRIVED', driver_id: DRIVER });
    expect((await call(Ctl.cancel, { cancel_reason: 'CHANGED_MY_MIND' })).status).toBe(400);
    withTrip({ trip_status: 'ARRIVED', driver_id: DRIVER });
    expect((await call(Ctl.cancel, { cancel_reason: 'OTHER', reason: 'no' })).status).toBe(400);
    withTrip({ trip_status: 'ARRIVED', driver_id: DRIVER });
    const out = await call(Ctl.cancel, { cancel_reason: 'NO_SHOW', reason: 'Rider unreachable for 40 minutes' });
    expect(out.status).toBe(200);
    expect(out.json.message).toBe('Trip T2Dtrip-0953 cancelled.');
    expect(mockAxios.mock.calls[0][0].data).toEqual({ cancel_reason: 'NO_SHOW', cancel_by: 'ADMIN', notes: 'Rider unreachable for 40 minutes' });
  });

  it('marks a started trip completed, with a reason', async () => {
    withTrip({ trip_status: 'LIVE', driver_id: DRIVER });
    expect((await call(Ctl.complete, {})).status).toBe(400);
    withTrip({ trip_status: 'LIVE', driver_id: DRIVER });
    const out = await call(Ctl.complete, { reason: 'Driver confirmed drop by phone' });
    expect(out.status).toBe(200);
    expect(mockAxios.mock.calls[0][0].url).toMatch(new RegExp(`/api/trips/${ID}/complete$`));
  });

  it("passes the booking API's refusal on, with its status and message", async () => {
    withTrip({ trip_status: 'REQUESTED' });
    mockAxios.mockRejectedValueOnce({ response: { status: 400, data: { message: 'Driver is already on an active trip' } } });
    const out = await call(Ctl.assign, { driver_id: OTHER });
    expect(out.status).toBe(400);
    expect(out.json.message).toBe('Driver is already on an active trip');
  });

  it('says so when the booking API cannot be reached', async () => {
    withTrip({ trip_status: 'REQUESTED' });
    mockAxios.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const out = await call(Ctl.notify, { radius: 2000 });
    expect(out.status).toBe(502);
    expect(out.json.message).toMatch(/could not be reached/);
  });

  it('describes the actions for the drawer, using the finance switches', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ value: { enforcement_mode: 'ENFORCE', admin_review_enabled: true } }] });
    const r = await actionsFor({ trip_status: 'ACCEPTED', driver_id: DRIVER, payment_status: 'PAID', paid_amount: 120 });
    expect(r.actions.assign.ok).toBe(false);
    expect(r.cancel_outcome).toMatchObject({ refund: 'review', paidAmount: 120 });
    mockQuery.mockRejectedValueOnce(new Error('no table'));
    expect((await actionsFor({ trip_status: 'LIVE' })).cancel_outcome.refund).toBe('none');
  });
});

describe('activity log', () => {
  it('records each action with its reason', () => {
    for (const p of ['assign', 'notify', 'fare', 'cancel', 'complete']) {
      const found = findRule('POST', `/trips/${ID}/actions/${p}`);
      expect(found?.rule.entity).toBe('trip');
      expect(found?.params.id).toBe(ID);
    }
    const fare = findRule('POST', `/trips/${ID}/actions/fare`)!.rule;
    expect(fare.reason?.({ reason: 'Tolls charged twice' })).toBe('Tolls charged twice');
    expect(fare.detail?.({ params: {}, body: {}, response: null, before: { total_fare: 300 }, after: { total_fare: 250 } } as any)).toBe('₹300 → ₹250');
    const cancel = findRule('POST', `/trips/${ID}/actions/cancel`)!.rule;
    expect(cancel.reason?.({ cancel_reason: 'NO_SHOW', reason: 'Unreachable' })).toBe('NO_SHOW: Unreachable');
    const assign = findRule('POST', `/trips/${ID}/actions/assign`)!.rule;
    expect(typeof assign.action === 'function' && assign.action({ before: { driver_id: DRIVER } } as any)).toBe('TRIP_REASSIGNED');
    for (const k of ['TRIP_REASSIGNED', 'TRIP_DRIVERS_NOTIFIED', 'TRIP_FARE_CHANGED', 'TRIP_FORCE_COMPLETED']) expect(ACTION_LABELS[k]).toBeTruthy();
  });
});
