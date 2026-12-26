// src/modules/trip-management/tripActions.controller.ts
/**
 * Admin actions on one trip: assign, notify nearby drivers, change fare, cancel, mark completed.
 *
 * Each checks the trip's current state (tripActions.rules), asks for a reason where one is
 * needed, then has the booking API make the change (it owns trip state, sockets and money).
 * The activity log records who did it and why (see activity.catalog: /trips/:id/actions/...).
 */
import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import config from '../../config';
import { query } from '../../shared/database';
import { logger } from '../../shared/logger';
import { UUID_RE } from './tripList.repository';
import {
  ADMIN_CANCEL_REASONS,
  NOTIFY_RADII,
  REASON_MAX,
  cancelOutcome,
  fareError,
  reasonError,
  tripActions,
  type TripActionKey,
  type TripState,
} from './tripActions.rules';

type TripRow = TripState & {
  trip_id: string;
  trip_code: string | null;
  payment_status: string | null;
  paid_amount: number;
  total_fare: number;
};

export class TripActionError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function loadTripState(id: string): Promise<TripRow | null> {
  if (!UUID_RE.test(id)) return null;
  const r = await query(
    `SELECT trip_id, trip_code, trip_status::text AS trip_status, driver_id, pricing_model,
            payment_status::text AS payment_status, COALESCE(paid_amount, 0)::float AS paid_amount,
            COALESCE(total_fare, 0)::float AS total_fare
       FROM trips WHERE trip_id = $1`,
    [id]
  );
  return (r.rows[0] as TripRow) ?? null;
}

/** The booking API's finance switches: SHADOW records only; ENFORCE moves money. */
export async function financeConfig(): Promise<{ enforcement_mode: string; admin_review_enabled: boolean }> {
  try {
    const r = await query(`SELECT value FROM system_config WHERE key = 'finance_config'`);
    const v = (r.rows[0]?.value ?? {}) as Record<string, unknown>;
    return {
      enforcement_mode: v.enforcement_mode === 'ENFORCE' ? 'ENFORCE' : 'SHADOW',
      admin_review_enabled: typeof v.admin_review_enabled === 'boolean' ? v.admin_review_enabled : true,
    };
  } catch {
    // Same defaults as the booking API.
    return { enforcement_mode: 'SHADOW', admin_review_enabled: true };
  }
}

/** Calls the booking API as this admin. Its error message is passed on as it is. */
async function bookingApi(req: Request, method: 'POST' | 'PATCH', path: string, data: unknown) {
  try {
    const res = await axios({
      method,
      url: `${config.userDriverApiUrl}/api/trips${path}`,
      data,
      timeout: 20_000,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.internalServiceApiKey,
        'x-admin-id': String((req as Request & { user?: { id?: string } }).user?.id ?? ''),
        ...(req.headers.authorization && { Authorization: req.headers.authorization }),
      },
    });
    return res.data as { message?: string; data?: unknown };
  } catch (err: any) {
    const status = Number(err?.response?.status) || 502;
    const body = err?.response?.data;
    const message =
      (typeof body?.message === 'string' && body.message) ||
      (typeof body?.data?.message === 'string' && body.data.message) ||
      (err?.response ? 'The booking service refused the change.' : 'The booking service could not be reached. Try again.');
    logger.warn(`[trip-actions] ${method} ${path} → ${status}: ${message}`);
    throw new TripActionError(status, message, body?.code);
  }
}

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Loads the trip, checks the action is allowed now, then runs it. */
function action(
  key: TripActionKey,
  // eslint-disable-next-line no-unused-vars
  run: (req: Request, trip: TripRow) => Promise<{ message: string; data?: unknown }>
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const trip = await loadTripState(String(req.params.id));
      if (!trip) return res.status(404).json({ success: false, message: 'Trip not found' });
      const state = tripActions(trip)[key];
      if (!state.ok) return res.status(409).json({ success: false, code: 'ACTION_NOT_ALLOWED', message: state.why });
      const out = await run(req, trip);
      return res.status(200).json({ success: true, message: out.message, data: out.data ?? null });
    } catch (error) {
      if (error instanceof TripActionError) {
        return res.status(error.status).json({ success: false, code: error.code, message: error.message });
      }
      next(error);
    }
  };
}

const bad = (message: string) => new TripActionError(400, message, 'INVALID');

export const TripActionsController = {
  /** POST /trips/:id/actions/assign { driver_id, note? } */
  assign: action('assign', async (req, trip) => {
    const driverId = text(req.body?.driver_id);
    if (!UUID_RE.test(driverId)) throw bad('Choose a driver.');
    if (text(req.body?.note).length > REASON_MAX) throw bad(`Keep the note under ${REASON_MAX} characters.`);
    if (trip.driver_id === driverId) throw bad('This driver already has the trip.');
    const r = await bookingApi(req, 'POST', `/${trip.trip_id}/assign`, { driver_id: driverId });
    return { message: trip.driver_id ? 'Trip moved to the new driver. Waiting for them to accept.' : 'Trip sent to the driver. Waiting for them to accept.', data: r.data };
  }),

  /** POST /trips/:id/actions/notify { radius } */
  notify: action('notify', async (req, trip) => {
    const radius = Number(req.body?.radius);
    if (!NOTIFY_RADII.includes(radius)) throw bad('Choose a search radius.');
    const r = await bookingApi(req, 'POST', `/${trip.trip_id}/trigger`, { radius });
    const n = Number((r.data as { notifiedCount?: number } | undefined)?.notifiedCount ?? 0);
    return { message: n ? `Alert sent to ${n} driver${n === 1 ? '' : 's'} nearby.` : 'No drivers were in range. Try a wider radius.', data: { notifiedCount: n } };
  }),

  /** POST /trips/:id/actions/fare { total_fare, reason } */
  fare: action('fare', async (req, trip) => {
    const fareErr = fareError(req.body?.total_fare, trip.total_fare);
    if (fareErr) throw bad(fareErr);
    const reasonErr = reasonError(req.body?.reason, 'a reason for the change');
    if (reasonErr) throw bad(reasonErr);
    const fare = Math.round(Number(req.body.total_fare) * 100) / 100;
    const r = await bookingApi(req, 'PATCH', `/update/${trip.trip_id}`, { total_fare: fare });
    return { message: `Fare changed to ₹${fare.toLocaleString('en-IN')}.`, data: r.data };
  }),

  /** POST /trips/:id/actions/cancel { cancel_reason, reason? } (reason required for OTHER) */
  cancel: action('cancel', async (req, trip) => {
    const code = text(req.body?.cancel_reason);
    if (!(ADMIN_CANCEL_REASONS as readonly string[]).includes(code)) throw bad('Choose why the trip is being cancelled.');
    const note = text(req.body?.reason);
    if (code === 'OTHER') {
      const err = reasonError(note, 'the reason');
      if (err) throw bad(err);
    } else if (note.length > REASON_MAX) throw bad(`Keep the note under ${REASON_MAX} characters.`);
    const r = await bookingApi(req, 'POST', `/cancel/${trip.trip_id}`, {
      cancel_reason: code,
      cancel_by: 'ADMIN',
      ...(note && { notes: note }),
    });
    return { message: trip.trip_code ? `Trip ${trip.trip_code} cancelled.` : 'Trip cancelled.', data: r.data };
  }),

  /** POST /trips/:id/actions/complete { reason }: a started trip the driver never ended. */
  complete: action('complete', async (req, trip) => {
    const err = reasonError(req.body?.reason, 'a reason');
    if (err) throw bad(err);
    const r = await bookingApi(req, 'POST', `/${trip.trip_id}/complete`, {});
    return { message: trip.trip_code ? `Trip ${trip.trip_code} marked completed.` : 'Trip marked completed.', data: r.data };
  }),
};

/** What each action allows now, and what cancelling would do to money: for the trip drawer. */
export async function actionsFor(trip: TripState & { payment_status?: string | null; paid_amount?: number | null }) {
  return { actions: tripActions(trip), cancel_outcome: cancelOutcome(trip, await financeConfig()) };
}
