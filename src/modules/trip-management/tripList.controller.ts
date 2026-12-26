// src/modules/trip-management/tripList.controller.ts
import { Request, Response, NextFunction } from 'express';
import { csvDocument, dateParam, listParam, numberParam } from '../../shared/listQuery';
import { TRIP_EXPORT_MAX_ROWS, TripListRepository, type TripQuery, type TripRow } from './tripList.repository';
import { actionsFor } from './tripActions.controller';
import { tripActions } from './tripActions.rules';
import {
  PAYMENT_STATES,
  TRIP_ISSUE_CODES,
  TRIP_VIEWS,
  tripIssueText,
  type PaymentState,
  type TripIssueCode,
} from './tripList.rules';

export const TRIP_MAX_PAGE_SIZE = 100;
const RIDE_TYPES = ['ONE_WAY', 'ROUND_TRIP', 'OUTSTATION', 'DAILY', 'SCHEDULED', 'OUTSTATION_ONE_WAY', 'OUTSTATION_ROUND_TRIP'];
const CANCEL_BY = ['USER', 'DRIVER', 'ADMIN', 'SYSTEM'];

const oneOf = <T extends string>(values: readonly T[], raw: unknown): T | undefined =>
  (values as readonly string[]).includes(String(raw)) ? (raw as T) : undefined;

/** Turns the Trips list query string into a safe TripQuery; unknown values are dropped. */
export function parseTripQuery(q: Record<string, unknown>): TripQuery {
  const page = Math.max(1, Math.floor(numberParam(q.page) ?? 1));
  const limit = Math.min(TRIP_MAX_PAGE_SIZE, Math.max(1, Math.floor(numberParam(q.limit) ?? 20)));
  const search = typeof q.search === 'string' ? q.search.trim().slice(0, 100) : '';
  let from = dateParam(q.from);
  let to = dateParam(q.to);
  // A reversed range is read the way it was meant.
  if (from && to && from > to) [from, to] = [to, from];

  return {
    page,
    limit,
    view: oneOf(TRIP_VIEWS, q.view) ?? 'all',
    search: search || undefined,
    from,
    to,
    dateBy: q.date_by === 'pickup' ? 'pickup' : 'booked',
    rideTypes: listParam(q.ride_type).filter((v) => RIDE_TYPES.includes(v)),
    booking: oneOf(['LIVE', 'SCHEDULED'] as const, q.booking),
    payments: listParam(q.payment).filter((v): v is PaymentState => (PAYMENT_STATES as readonly string[]).includes(v)),
    driver: oneOf(['assigned', 'unassigned'] as const, q.driver),
    cancelBy: listParam(q.cancel_by).filter((v) => CANCEL_BY.includes(v)),
    issues: listParam(q.issue).filter((v): v is TripIssueCode => (TRIP_ISSUE_CODES as readonly string[]).includes(v)),
    sort: typeof q.sort === 'string' ? q.sort : 'booked',
    order: q.order === 'asc' ? 'asc' : 'desc',
  };
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : '');

/** CSV columns for the trip export, in order. */
// The base no-unused-vars rule misreads parameter names in function types.
// eslint-disable-next-line no-unused-vars
export const TRIP_EXPORT_COLUMNS: [string, (r: TripRow) => unknown][] = [
  ['Trip code', (r) => r.trip_code],
  ['Status', (r) => r.trip_status],
  ['Booked at (UTC)', (r) => iso(r.created_at)],
  ['Pickup at (UTC)', (r) => iso(r.scheduled_start_time)],
  ['Booking', (r) => r.booking_type],
  ['Ride type', (r) => r.ride_type],
  ['Rider', (r) => r.user_name],
  ['Rider phone', (r) => r.user_phone],
  ['Driver', (r) => r.driver_name],
  ['Driver phone', (r) => r.driver_phone],
  ['Vehicle', (r) => r.car_number],
  ['Pickup', (r) => r.pickup_address],
  ['Drop', (r) => r.drop_address],
  ['Distance (km)', (r) => r.distance_km],
  ['Fare (INR)', (r) => r.fare],
  ['Paid (INR)', (r) => r.paid_amount],
  ['Payment', (r) => r.payment_state],
  ['Cancelled by', (r) => r.cancel_by],
  ['Cancel reason', (r) => r.cancel_reason],
  ['Needs attention', (r) => (r.issues || []).map(tripIssueText).join('; ')],
];

export const TripListController = {
  /** GET /trips/list: one page, the tab counts and the "now" numbers. */
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseTripQuery(req.query as Record<string, unknown>);
      const data = await TripListRepository.findPage(q);
      // What each row allows now, so the row menu can disable an action and say why.
      const trips = data.trips.map((t) => ({
        ...t,
        actions: tripActions({ trip_status: String(t.trip_status), driver_id: t.driver_id as string | null, pricing_model: t.pricing_model as string | null }),
      }));
      return res.status(200).json({ success: true, data: { ...data, trips, page: q.page, limit: q.limit } });
    } catch (error) {
      next(error);
    }
  },

  /** GET /trips/list/export: the filtered trips as a CSV file (same filters as the list). */
  async export(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseTripQuery(req.query as Record<string, unknown>);
      const { rows, truncated } = await TripListRepository.findForExport(q);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="trips-${stamp}.csv"`);
      res.setHeader('X-Export-Rows', String(rows.length));
      res.setHeader('X-Export-Truncated', truncated ? String(TRIP_EXPORT_MAX_ROWS) : 'false');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows, X-Export-Truncated');
      return res.status(200).send(csvDocument(TRIP_EXPORT_COLUMNS, rows));
    } catch (error) {
      next(error);
    }
  },

  /** GET /trips/details/:id: one trip (by id or trip code) with its history. */
  async detail(req: Request, res: Response, next: NextFunction) {
    try {
      const trip = await TripListRepository.findOne(String(req.params.id));
      if (!trip) return res.status(404).json({ success: false, message: 'Trip not found' });
      const allowed = await actionsFor({
        trip_status: String(trip.trip_status),
        driver_id: trip.driver_id as string | null,
        pricing_model: trip.pricing_model as string | null,
        payment_status: trip.payment_status as string | null,
        paid_amount: Number(trip.paid_amount ?? 0),
      });
      return res.status(200).json({ success: true, data: { ...trip, ...allowed } });
    } catch (error) {
      next(error);
    }
  },

  /** GET /trips/details/:id/route: the GPS points of one trip, for the route replay. */
  async route(req: Request, res: Response, next: NextFunction) {
    try {
      const route = await TripListRepository.findRoute(String(req.params.id));
      if (!route) return res.status(404).json({ success: false, message: 'Trip not found' });
      return res.status(200).json({ success: true, data: route });
    } catch (error) {
      next(error);
    }
  },
};
