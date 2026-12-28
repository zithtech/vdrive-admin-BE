import { TaxRepository } from '../tax-management/tax.repository';
import { calculateFare, perMinutePaise, type FareBreakdown } from './ridePricing.engine';
import type { RidePricingConfig } from './ridePricing.model';
import { RidePricingRepository } from './ridePricing.repository';
import { RoutingService, type LatLng, type RouteSource } from './routing.service';

export const TIME_BASED_RIDE_TYPE = 'standard';

export interface EstimateRequest {
  /** App's own route result (Google Directions on the phone); used when the server can't route. */
  distance_km?: number | null;
  duration_min?: number | null;
  pickup?: LatLng | null;
  drop?: LatLng | null;
  /** Assigned/candidate driver's position, for the driver-specific pickup allowance. */
  driver_location?: LatLng | null;
  trip_type?: 'one_way' | 'round_trip';
  is_outstation?: boolean;
  days?: number;
  driver_type?: string;
}

export interface TaxLine {
  tax_name: string;
  percentage: number;
  amount_paise: number;
}

/** Immutable estimate snapshot. Store it with the booking; store every later revision separately. */
export interface FareEstimate {
  model: 'time_based';
  pricing_config_id: string;
  pricing_version: number;
  currency: string;
  rates: {
    hourly_rate_paise: number;
    per_minute_rate_paise: number;
    pickup_rate_paise_per_min: number;
    day_halt_enabled: boolean;
    day_halt_amount_paise: number;
  };
  route: { distance_m: number; duration_s: number; source: RouteSource; round_trip: boolean };
  pickup: { included: boolean; distance_m: number; duration_s: number; source: RouteSource | null };
  breakdown: FareBreakdown;
  taxes: TaxLine[];
  total_with_tax_paise: number;
  note: string;
  generated_at: string;
}

const NOTE =
  'Estimated fare is based on the expected journey time and driver pickup time. The final amount is calculated from actual ride time and any approved day halts.';

export const EstimateService = {
  /** The live time-based version, or null when the old pricing is still live. */
  async liveConfig(): Promise<RidePricingConfig | null> {
    return RidePricingRepository.findActive();
  },

  async estimate(req: EstimateRequest, cfg: RidePricingConfig): Promise<FareEstimate> {
    const roundTrip = req.trip_type === 'round_trip';

    const [leg, pickupLeg, taxes] = await Promise.all([
      RoutingService.estimate({
        from: req.pickup,
        to: req.drop,
        client_distance_km: req.distance_km,
        client_duration_min: req.duration_min,
      }),
      req.driver_location && req.pickup
        ? RoutingService.estimate({ from: req.driver_location, to: req.pickup })
        : Promise.resolve(null),
      TaxRepository.getActiveTaxes(),
    ]);

    // The server route is one leg; the app's duration already covers the trip as booked.
    const factor = roundTrip && leg.source === 'google_routes' ? 2 : 1;
    const route = { ...leg, distance_m: leg.distance_m * factor, duration_s: leg.duration_s * factor, round_trip: roundTrip };

    // No driver yet → trip estimate without pickup allowance (it is added when a driver is assigned).
    const pickupUsable = !!pickupLeg && (pickupLeg.source === 'google_routes' || pickupLeg.source === 'straight_line');
    const pickup = {
      included: pickupUsable,
      distance_m: pickupUsable ? pickupLeg!.distance_m : 0,
      duration_s: pickupUsable ? pickupLeg!.duration_s : 0,
      source: pickupLeg ? pickupLeg.source : null,
    };

    const breakdown = calculateFare(
      { pickup_seconds: pickup.duration_s, ride_seconds: route.duration_s, day_halt_count: 0 },
      cfg
    );

    const taxLines: TaxLine[] = taxes.map((t: any) => ({
      tax_name: t.tax_name,
      percentage: Number(t.percentage),
      amount_paise: Math.round((breakdown.total_fare_paise * Number(t.percentage)) / 100),
    }));

    return {
      model: 'time_based',
      pricing_config_id: cfg.id,
      pricing_version: cfg.version,
      currency: cfg.currency,
      rates: {
        hourly_rate_paise: cfg.hourly_rate_paise,
        per_minute_rate_paise: perMinutePaise(cfg.hourly_rate_paise),
        pickup_rate_paise_per_min: cfg.pickup_rate_paise_per_min,
        day_halt_enabled: cfg.day_halt_enabled,
        day_halt_amount_paise: cfg.day_halt_amount_paise,
      },
      route,
      pickup,
      breakdown,
      taxes: taxLines,
      total_with_tax_paise: breakdown.total_fare_paise + taxLines.reduce((s, t) => s + t.amount_paise, 0),
      note: NOTE,
      generated_at: new Date().toISOString(),
    };
  },

  /**
   * Same response shape as the old calculator, so the current customer app shows the new
   * estimate without a release. The app adds fare_details.time_charge on top of total_fare as
   * a separate "allowance", so it is sent as 0 here to avoid counting the ride twice.
   * One rate for every driver tier.
   */
  toLegacyShape(est: FareEstimate, req: EstimateRequest) {
    const r = (paise: number) => paise / 100;
    // One hourly rate for every ride, so there is a single option: no Normal/Elite/Premium choice.
    // 'standard' reads as the base category in older app builds that still render a category list.
    const types = [TIME_BASED_RIDE_TYPE];
    const distance_km = est.route.distance_m / 1000;
    const duration_min = est.route.duration_s / 60;

    return {
      success: true,
      pricing_model: 'time_based',
      trip_type: req.trip_type === 'round_trip' ? 'round_trip' : 'one_way',
      is_outstation: !!req.is_outstation,
      days: req.days && req.days > 0 ? req.days : 1,
      pricing_zone: null,
      time_slot_info: null,
      taxes_applied: est.taxes.map((t) => ({ tax_name: t.tax_name, percentage: t.percentage })),
      ride_options: types.map((ride_type) => ({
        ride_type,
        fare_details: {
          pricing_model: 'time_based',
          pricing_config_id: est.pricing_config_id,
          pricing_version: est.pricing_version,
          per_hour: r(est.rates.hourly_rate_paise),
          per_minute: r(est.rates.per_minute_rate_paise),
          per_km: 0,
          distance_km,
          duration_min,
          hours: duration_min / 60,
          pickup_allowance: r(est.breakdown.pickup_fare_paise),
          ride_fare: r(est.breakdown.ride_fare_paise),
          day_halt_amount: est.rates.day_halt_enabled ? r(est.rates.day_halt_amount_paise) : 0,
          time_charge: 0,
          distance_charge: 0,
          return_charge: 0,
          night_charge: 0,
          surge_multiplier: 1,
          hotspot_fare: 0,
          outstation_allowance: 0,
          minimum_fare: 0,
          subtotal: r(est.breakdown.total_fare_paise),
          fare: r(est.breakdown.total_fare_paise),
          taxes: est.taxes.map((t) => ({ tax_name: t.tax_name, percentage: t.percentage, amount: r(t.amount_paise) })),
          total_taxes: r(est.total_with_tax_paise - est.breakdown.total_fare_paise),
          total_fare: r(est.total_with_tax_paise),
        },
      })),
      estimate: est,
    };
  },
};
