declare const jest: any;

/** In-memory stand-in for the pricing tables, so the switch rules run end to end. */
type Row = { id: string; version: number; status: 'DRAFT' | 'ACTIVE' | 'INACTIVE'; effective_from: number | null; effective_until: number | null };
const db: { rows: Row[]; legacy: boolean; clock: number; audit: string[] } = { rows: [], legacy: true, clock: 0, audit: [] };
const tick = () => ++db.clock;

jest.mock('../modules/ride-pricing/ridePricing.repository', () => ({
  RidePricingRepository: {
    ensureTables: async () => undefined,
    withTransaction: async (fn: (tx: unknown) => unknown) => fn({}),
    findById: async (id: string) => db.rows.find((r) => r.id === id) ?? null,
    findActive: async () => db.rows.find((r) => r.status === 'ACTIVE') ?? null,
    findLastLive: async () =>
      db.rows
        .filter((r) => r.status === 'INACTIVE' && r.effective_from != null)
        .sort((a, b) => (b.effective_until ?? 0) - (a.effective_until ?? 0))[0] ?? null,
    setActive: async (id: string) => {
      const r = db.rows.find((x) => x.id === id)!;
      Object.assign(r, { status: 'ACTIVE', effective_from: tick(), effective_until: null });
    },
    setInactive: async (id: string) => {
      const r = db.rows.find((x) => x.id === id)!;
      Object.assign(r, { status: 'INACTIVE', effective_until: tick() });
    },
    getLegacyState: async () => ({ enabled: db.legacy, updated_at: null }),
    setLegacyEnabled: async (on: boolean) => {
      db.legacy = on;
    },
    countLegacyRules: async () => 4,
    addAudit: async (e: { action: string }) => {
      db.audit.push(e.action);
    },
  },
}));

import { RidePricingService } from '../modules/ride-pricing/ridePricing.service';

const draft = (id: string, version: number): Row => ({ id, version, status: 'DRAFT', effective_from: null, effective_until: null });

describe('Pricing system switch', () => {
  beforeEach(() => {
    db.rows = [draft('v1', 1), draft('v2', 2)];
    db.legacy = true;
    db.clock = 0;
    db.audit = [];
  });

  it('starts on the old pricing and refuses to switch to new with no version named or used before', async () => {
    expect((await RidePricingService.getOverview()).live_system).toBe('legacy');
    await expect(RidePricingService.switchSystem('time_based', null, 'admin')).rejects.toMatchObject({ statusCode: 409 });
  });

  it('switches to the new pricing with a chosen version and turns the old pricing off', async () => {
    const ov = await RidePricingService.switchSystem('time_based', 'v2', 'admin');
    expect(ov.live_system).toBe('time_based');
    expect(ov.active?.id).toBe('v2');
    expect(db.legacy).toBe(false);
  });

  it('switches back to the old pricing, keeping the version, and restores it when switched on again', async () => {
    await RidePricingService.switchSystem('time_based', 'v2', 'admin');
    const off = await RidePricingService.switchSystem('legacy', null, 'admin');
    expect(off.live_system).toBe('legacy');
    expect(off.last_live?.id).toBe('v2');
    expect(db.legacy).toBe(true);
    expect(db.rows.find((r) => r.id === 'v2')?.status).toBe('INACTIVE');

    const on = await RidePricingService.switchSystem('time_based', null, 'admin');
    expect(on.active?.id).toBe('v2');
    expect(db.legacy).toBe(false);
  });

  it('restores the most recently live version, not an older one', async () => {
    await RidePricingService.switchSystem('time_based', 'v1', 'admin');
    await RidePricingService.switchSystem('time_based', 'v2', 'admin'); // v1 replaced by v2
    await RidePricingService.switchSystem('legacy', null, 'admin');
    expect((await RidePricingService.switchSystem('time_based', null, 'admin')).active?.id).toBe('v2');
  });

  it('is idempotent in both directions', async () => {
    await RidePricingService.switchSystem('legacy', null, 'admin');
    expect(db.audit).toEqual([]);
    await RidePricingService.switchSystem('time_based', 'v1', 'admin');
    const n = db.audit.length;
    await RidePricingService.switchSystem('time_based', null, 'admin');
    expect(db.audit.length).toBe(n);
    expect(db.rows.filter((r) => r.status === 'ACTIVE').length).toBe(1);
  });
});
