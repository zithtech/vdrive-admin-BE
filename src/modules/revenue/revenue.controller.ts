// src/modules/revenue/revenue.controller.ts
import { NextFunction, Request, Response } from 'express';
import { successResponse } from '../../shared/errorHandler';
import { RevenueRepository, type Group, type Range, type RevenueSource } from './revenue.repository';

type Q = Record<string, string | undefined>;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 3660; // about ten years
const EXPORT_LIMIT = 10_000;

/** Today in India time, YYYY-MM-DD. */
const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** from/to as India-time days; default the last 30 days. Throws 400 on a bad range. */
export const rangeOf = (q: Q): Range => {
  const to = q.to && DAY.test(q.to) ? q.to : todayIst();
  const from = q.from && DAY.test(q.from) ? q.from : addDays(to, -29);
  const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
  if (!Number.isFinite(days) || days < 0) throw { statusCode: 400, message: '"from" must be on or before "to"' };
  if (days > MAX_DAYS) throw { statusCode: 400, message: 'Date range is too long (max 10 years)' };
  return { from, to };
};

const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
const paging = (q: Q, max = 100) => ({ page: num(q.page, 1), limit: Math.min(num(q.limit, 20), max) });
const partyType = (v?: string): 'CUSTOMER' | 'DRIVER' | undefined => (v === 'CUSTOMER' || v === 'DRIVER' ? v : undefined);
const SOURCES = ['RIDE_RECHARGE', 'DRIVER_TOPUP', 'CUSTOMER_TOPUP'];
const sourcesOf = (v?: string): RevenueSource[] | undefined => {
  const list = String(v ?? '').split(',').map((x) => x.trim()).filter((x) => SOURCES.includes(x));
  return list.length ? (list as RevenueSource[]) : undefined;
};

const read =
  (fn: (req: Request) => Promise<unknown>, message: string) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      return successResponse(res, 200, message, await fn(req));
    } catch (err: any) {
      if (err?.statusCode === 400) return res.status(400).json({ success: false, statusCode: 400, message: err.message });
      next(err);
    }
  };

const paymentFilter = (q: Q, exporting: boolean) => ({
  ...rangeOf(q),
  ...(exporting ? { page: 1, limit: EXPORT_LIMIT } : paging(q)),
  // One source or a comma list, e.g. DRIVER_TOPUP,CUSTOMER_TOPUP for all wallet top-ups.
  sources: sourcesOf(q.source),
  partyType: partyType(q.party_type),
  partyId: q.party_id,
  search: q.search?.trim() || undefined,
});
const creditFilter = (q: Q, exporting: boolean) => ({
  ...rangeOf(q),
  ...(exporting ? { page: 1, limit: EXPORT_LIMIT } : paging(q)),
  type: q.type || undefined,
  unit: q.unit === 'CASH' || q.unit === 'RIDE_VALUE' ? (q.unit as 'CASH' | 'RIDE_VALUE') : undefined,
  partyType: partyType(q.party_type),
  search: q.search?.trim() || undefined,
});

/**
 * Revenue = money paid in (ride recharges + driver and customer wallet top-ups). Read-only.
 * Export routes return up to 10,000 rows in one go; the admin web turns them into Excel.
 */
export const RevenueController = {
  summary: read((req) => RevenueRepository.summary(rangeOf(req.query as Q)), 'Revenue summary'),
  timeseries: read((req) => {
    const q = req.query as Q;
    const group: Group = q.group === 'week' || q.group === 'month' ? q.group : 'day';
    return RevenueRepository.timeseries(rangeOf(q), group);
  }, 'Revenue over time'),
  payments: read((req) => RevenueRepository.listPayments(paymentFilter(req.query as Q, false)), 'Payments received'),
  exportPayments: read((req) => RevenueRepository.listPayments(paymentFilter(req.query as Q, true)), 'Payments received'),
  credits: read((req) => RevenueRepository.listCredits(creditFilter(req.query as Q, false)), 'Credits given'),
  exportCredits: read((req) => RevenueRepository.listCredits(creditFilter(req.query as Q, true)), 'Credits given'),
  topPayers: read((req) => {
    const q = req.query as Q;
    return RevenueRepository.topPayers(rangeOf(q), partyType(q.party_type) ?? 'DRIVER', Math.min(num(q.limit, 10), 50));
  }, 'Top payers'),
  statement: read((req) => {
    const y = Number((req.query as Q).year);
    return RevenueRepository.statement(Number.isInteger(y) && y >= 2020 && y <= 2100 ? y : Number(todayIst().slice(0, 4)));
  }, 'Revenue statement'),
  checks: read(() => RevenueRepository.checks(), 'Payment checks'),
};
