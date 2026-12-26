/**
 * Time-based ride pricing engine (pure functions, no I/O).
 *
 * Confirmed business rules:
 *  - Ride fare is exact per second: hourly rate × seconds / 3600 (40m 30s at ₹60/hr = ₹40.50).
 *  - Pickup allowance uses the ESTIMATED pickup duration, locked when the driver accepts.
 *  - Each approved day halt adds the configured fixed amount (per event).
 *  - Normal waiting is part of ride seconds; day-halt time is not.
 *
 * All money is integer paise and all durations are integer seconds. Each component is
 * rounded to the nearest paisa once, and the total is the sum of the rounded components,
 * so an invoice breakdown always adds up to its total.
 */

export interface FareRates {
  hourly_rate_paise: number;
  pickup_rate_paise_per_min: number;
  day_halt_enabled: boolean;
  day_halt_amount_paise: number;
}

export interface FareInput {
  /** Estimated (locked) pickup duration in seconds. */
  pickup_seconds: number;
  /** Active ride seconds, including normal waiting, excluding day halts. */
  ride_seconds: number;
  /** Number of approved day-halt events. */
  day_halt_count: number;
}

export interface FareBreakdown {
  pickup_fare_paise: number;
  ride_fare_paise: number;
  day_halt_fare_paise: number;
  total_fare_paise: number;
}

const assertCount = (name: string, value: number) => {
  if (!Number.isInteger(value) || value < 0) {
    throw { statusCode: 400, message: `${name} must be a non-negative whole number` };
  }
};

export const perMinutePaise = (hourlyRatePaise: number): number => hourlyRatePaise / 60;

export const calculateFare = (input: FareInput, rates: FareRates): FareBreakdown => {
  assertCount('pickup_seconds', input.pickup_seconds);
  assertCount('ride_seconds', input.ride_seconds);
  assertCount('day_halt_count', input.day_halt_count);
  assertCount('hourly_rate_paise', rates.hourly_rate_paise);
  assertCount('pickup_rate_paise_per_min', rates.pickup_rate_paise_per_min);
  assertCount('day_halt_amount_paise', rates.day_halt_amount_paise);

  const pickup = Math.round((input.pickup_seconds * rates.pickup_rate_paise_per_min) / 60);
  const ride = Math.round((input.ride_seconds * rates.hourly_rate_paise) / 3600);
  const halts = rates.day_halt_enabled ? input.day_halt_count * rates.day_halt_amount_paise : 0;

  return {
    pickup_fare_paise: pickup,
    ride_fare_paise: ride,
    day_halt_fare_paise: halts,
    total_fare_paise: pickup + ride + halts,
  };
};
