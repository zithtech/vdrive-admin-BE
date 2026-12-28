declare const jest: any;

const mockQuery = jest.fn();
jest.mock('../shared/database', () => ({ query: (...a: any[]) => mockQuery(...a) }));

import { rangeOf } from '../modules/revenue/revenue.controller';
import { previousRange, RevenueRepository } from '../modules/revenue/revenue.repository';

describe('revenue date ranges', () => {
  it('defaults to the last 30 days ending today (India time)', () => {
    const r = rangeOf({});
    const days = (Date.parse(r.to) - Date.parse(r.from)) / 86_400_000;
    expect(days).toBe(29);
  });

  it('keeps a valid range and refuses from > to', () => {
    expect(rangeOf({ from: '2026-12-01', to: '2026-12-24' })).toEqual({ from: '2026-12-01', to: '2026-12-24' });
    expect(() => rangeOf({ from: '2026-12-25', to: '2026-12-24' })).toThrow();
  });

  it('previous period has the same length and ends the day before', () => {
    expect(previousRange({ from: '2026-12-01', to: '2026-12-31' })).toEqual({ from: '2026-10-31', to: '2026-11-30' });
    expect(previousRange({ from: '2026-12-24', to: '2026-12-24' })).toEqual({ from: '2026-12-23', to: '2026-12-23' });
  });
});

describe('revenue summary', () => {
  beforeEach(() => mockQuery.mockReset());

  it('adds the three sources into the total and keeps credits apart', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('GROUP BY x.unit')) return { rows: [{ unit: 'CASH', count: 1, amount_paise: '5000' }] };
      return {
        rows: [
          { source: 'RIDE_RECHARGE', count: 2, amount_paise: '10000', payers: 2 },
          { source: 'CUSTOMER_TOPUP', count: 1, amount_paise: '50000', payers: 1 },
        ],
      };
    });
    const s = await RevenueRepository.summary({ from: '2026-12-01', to: '2026-12-24' });
    expect(s.total).toEqual({ count: 3, amount_paise: 60000 });
    expect(s.by_source.DRIVER_TOPUP).toEqual({ count: 0, amount_paise: 0, payers: 0 });
    expect(s.credits_given.CASH.amount_paise).toBe(5000);
    // credits never added to revenue
    expect(s.total.amount_paise).toBe(10000 + 50000);
  });

  it('revenue SQL counts only PAID recharges and top-ups with a Razorpay reference', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await RevenueRepository.summary({ from: '2026-12-01', to: '2026-12-24' });
    const sql = mockQuery.mock.calls.map((c: any[]) => c[0]).find((s: string) => s.includes('ride_recharge_payments'));
    expect(sql).toContain("payment_status = 'PAID'");
    expect(sql).toContain("transaction_type = 'TOPUP'");
    expect(sql).toContain("transaction_type = 'WALLET_TOPUP'");
    expect(sql).toContain('reference_id IS NOT NULL');
    expect(sql).not.toMatch(/FROM trips/);
  });
});
