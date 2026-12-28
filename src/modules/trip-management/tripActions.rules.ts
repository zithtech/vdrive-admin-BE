// src/modules/trip-management/tripActions.rules.ts
/**
 * Which admin actions a trip allows right now, and why not when it doesn't. The booking API owns
 * trip state and has the last word; these rules match what it accepts, so the Trips screen can
 * disable an action with a reason instead of letting it fail.
 */
import { TRIP_STARTED } from './tripList.rules';

export type TripActionKey = 'assign' | 'notify' | 'fare' | 'cancel' | 'complete';

export interface ActionState {
  ok: boolean;
  /** Why the action isn't available. */
  why?: string;
}

export interface TripState {
  trip_status: string;
  driver_id?: string | null;
  pricing_model?: string | null;
}

/** Cancel reasons an admin may give (cancel_reason_enum values). */
export const ADMIN_CANCEL_REASONS = ['NO_SHOW', 'TECHNICAL_ISSUE', 'PAYMENT_ISSUE', 'ACCIDENT', 'ADMIN_CANCELLED', 'OTHER'] as const;
export type AdminCancelReason = (typeof ADMIN_CANCEL_REASONS)[number];

export const REASON_MIN = 5;
export const REASON_MAX = 500;
export const FARE_MAX = 200_000;
export const NOTIFY_RADII = [500, 1000, 2000, 5000, 10000, 20000, 50000];

const CLOSED = new Set(['COMPLETED', 'CANCELLED', 'MID_CANCELLED']);
const STARTED = new Set<string>(TRIP_STARTED);

const yes: ActionState = { ok: true };
const no = (why: string): ActionState => ({ ok: false, why });

export const isTimeBased = (t: TripState) => t.pricing_model === 'time_based';

export function tripActions(t: TripState): Record<TripActionKey, ActionState> {
  const s = String(t.trip_status || '').toUpperCase();
  if (CLOSED.has(s)) {
    const done = no(s === 'COMPLETED' ? 'This trip is finished.' : 'This trip was cancelled.');
    return { assign: done, notify: done, fare: done, cancel: done, complete: done };
  }
  const searching = s === 'REQUESTED' || s === 'ASSIGNED';
  return {
    // The booking API assigns only while no driver has accepted.
    assign: searching ? yes : no('A driver has already accepted this trip. To change drivers, cancel it and book again.'),
    notify: s === 'REQUESTED' ? yes : no('Only a trip that is still looking for a driver can be sent to nearby drivers.'),
    fare: isTimeBased(t) ? no('This trip is priced by time: the server calculates the fare.') : yes,
    cancel: yes,
    complete: !STARTED.has(s)
      ? no('Only a trip that has started can be marked completed.')
      : s === 'DAY_HALT'
        ? no('The trip is on a day halt. The driver must resume it before it can be completed.')
        : isTimeBased(t)
          ? no('This trip is priced by time, so completing it now would bill every hour it was stuck. Cancel it instead.')
          : yes,
  };
}

/** A required reason: trimmed, long enough to mean something. Returns an error or null. */
export function reasonError(raw: unknown, what = 'a reason'): string | null {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text.length < REASON_MIN) return `Please give ${what} (at least ${REASON_MIN} characters).`;
  if (text.length > REASON_MAX) return `Keep it under ${REASON_MAX} characters.`;
  return null;
}

export function fareError(raw: unknown, current: number): string | null {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) return 'Enter a fare of ₹0 or more.';
  if (n > FARE_MAX) return `A fare over ₹${FARE_MAX.toLocaleString('en-IN')} looks wrong. Check the amount.`;
  if (Math.round(n * 100) === Math.round(current * 100)) return 'That is already the fare.';
  return null;
}

/** What cancelling does to money, for the confirmation step. */
export function cancelOutcome(
  t: TripState & { payment_status?: string | null; paid_amount?: number | null },
  finance: { enforcement_mode: string; admin_review_enabled: boolean }
) {
  const s = String(t.trip_status || '').toUpperCase();
  const paid = String(t.payment_status || '') === 'PAID' ? Number(t.paid_amount || 0) : 0;
  return {
    /** What the trip becomes. */
    becomes: STARTED.has(s) ? 'MID_CANCELLED' : 'CANCELLED',
    /** Admin cancellations never charge the rider or the driver. */
    fee: 'none' as const,
    refund:
      paid <= 0
        ? ('none' as const)
        : finance.enforcement_mode !== 'ENFORCE'
          ? ('manual' as const)
          : finance.admin_review_enabled
            ? ('review' as const)
            : ('wallet' as const),
    paidAmount: paid,
  };
}
