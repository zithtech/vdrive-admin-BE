declare const jest: any;

const routeMock = jest.fn();
const taxesMock = jest.fn();

jest.mock('../modules/ride-pricing/routing.service', () => ({
  RoutingService: { estimate: (...a: unknown[]) => routeMock(...a) },
}));
jest.mock('../modules/tax-management/tax.repository', () => ({
  TaxRepository: { getActiveTaxes: () => taxesMock() },
}));
jest.mock('../modules/ride-pricing/ridePricing.repository', () => ({ RidePricingRepository: {} }));

import { EstimateService } from '../modules/ride-pricing/estimate.service';
import type { RidePricingConfig } from '../modules/ride-pricing/ridePricing.model';

const cfg = {
  id: 'cfg-1',
  version: 3,
  currency: 'INR',
  hourly_rate_paise: 6000,
  pickup_rate_paise_per_min: 100,
  day_halt_enabled: true,
  day_halt_amount_paise: 40000,
} as RidePricingConfig;

const google = (distance_m: number, minutes: number) => ({ distance_m, duration_s: minutes * 60, source: 'google_routes' });

describe('Time-based fare estimate', () => {
  beforeEach(() => {
    routeMock.mockReset();
    taxesMock.mockReset();
    taxesMock.mockResolvedValue([]);
  });

  it('no driver yet: trip estimate without pickup allowance', async () => {
    routeMock.mockResolvedValueOnce({ distance_m: 25000, duration_s: 3600, source: 'client' });
    const est = await EstimateService.estimate({ distance_km: 25, duration_min: 60 }, cfg);
    expect(est.pickup.included).toBe(false);
    expect(est.breakdown).toEqual({ pickup_fare_paise: 0, ride_fare_paise: 6000, day_halt_fare_paise: 0, total_fare_paise: 6000 });
    expect(est.pricing_version).toBe(3);
  });

  it('driver known: 15 min pickup + 60 min ride = ₹75', async () => {
    routeMock.mockResolvedValueOnce(google(25000, 60)).mockResolvedValueOnce(google(6000, 15));
    const est = await EstimateService.estimate(
      { pickup: { lat: 13, lng: 80 }, drop: { lat: 13.1, lng: 80.2 }, driver_location: { lat: 12.9, lng: 80 } },
      cfg
    );
    expect(est.pickup).toMatchObject({ included: true, duration_s: 900 });
    expect(est.breakdown.total_fare_paise).toBe(7500);
  });

  it('day halts are never in the estimate', async () => {
    routeMock.mockResolvedValueOnce(google(1000, 600));
    const est = await EstimateService.estimate({ pickup: { lat: 1, lng: 1 }, drop: { lat: 2, lng: 2 } }, cfg);
    expect(est.breakdown.day_halt_fare_paise).toBe(0);
  });

  it('round trip doubles a one-leg server route, not the app duration', async () => {
    routeMock.mockResolvedValueOnce(google(10000, 30));
    const g = await EstimateService.estimate({ pickup: { lat: 1, lng: 1 }, drop: { lat: 2, lng: 2 }, trip_type: 'round_trip' }, cfg);
    expect(g.route.duration_s).toBe(3600);

    routeMock.mockResolvedValueOnce({ distance_m: 20000, duration_s: 3600, source: 'client' });
    const c = await EstimateService.estimate({ distance_km: 20, duration_min: 60, trip_type: 'round_trip' }, cfg);
    expect(c.route.duration_s).toBe(3600);
  });

  it('adds active taxes on top as separate lines', async () => {
    taxesMock.mockResolvedValue([{ tax_name: 'GST', percentage: '5' }]);
    routeMock.mockResolvedValueOnce({ distance_m: 0, duration_s: 3600, source: 'client' });
    const est = await EstimateService.estimate({ distance_km: 0, duration_min: 60 }, cfg);
    expect(est.taxes).toEqual([{ tax_name: 'GST', percentage: 5, amount_paise: 300 }]);
    expect(est.total_with_tax_paise).toBe(6300);
  });

  it('old response shape: one standard option (no tiers), time_charge 0 so the app does not add it twice', async () => {
    routeMock.mockResolvedValueOnce({ distance_m: 25000, duration_s: 3600, source: 'client' });
    const req = { distance_km: 25, duration_min: 60 };
    const shaped = EstimateService.toLegacyShape(await EstimateService.estimate(req, cfg), req);
    expect(shaped.ride_options.map((o) => o.ride_type)).toEqual(['standard']);
    for (const o of shaped.ride_options) {
      expect(o.fare_details.total_fare).toBe(60);
      expect(o.fare_details.time_charge).toBe(0);
      expect(o.fare_details.pricing_version).toBe(3);
    }
    expect(shaped.pricing_model).toBe('time_based');
  });
});
