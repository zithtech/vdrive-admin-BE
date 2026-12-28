declare const jest: any;

jest.mock('../config', () => ({ __esModule: true, default: { googleMapsApiKey: '' } }));

import { RoutingService } from '../modules/ride-pricing/routing.service';

describe('Routing fallbacks (no server Google key)', () => {
  it("uses the app's route when coordinates can't be routed", async () => {
    const r = await RoutingService.estimate({ from: { lat: 1, lng: 1 }, to: { lat: 2, lng: 2 }, client_distance_km: 12.5, client_duration_min: 40.5 });
    expect(r).toEqual({ distance_m: 12500, duration_s: 2430, source: 'client' });
  });

  it('falls back to 30 km/h when the app sent no duration', async () => {
    const r = await RoutingService.estimate({ client_distance_km: 10 });
    expect(r).toEqual({ distance_m: 10000, duration_s: 1200, source: 'distance_speed' });
  });

  it('only coordinates (driver → pickup): straight line × 1.3 at 30 km/h', async () => {
    // 0.01° latitude ≈ 1112 m → 1446 m of road → ~174 s
    const r = await RoutingService.estimate({ from: { lat: 13.0, lng: 80.2 }, to: { lat: 13.01, lng: 80.2 } });
    expect(r.source).toBe('straight_line');
    expect(r.distance_m).toBeGreaterThan(1440);
    expect(r.distance_m).toBeLessThan(1450);
    expect(r.duration_s).toBe(Math.round((r.distance_m / 500) * 60));
  });
});
