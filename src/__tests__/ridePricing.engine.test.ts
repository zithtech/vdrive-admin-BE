import { calculateFare, type FareRates } from '../modules/ride-pricing/ridePricing.engine';

const rates: FareRates = {
  hourly_rate_paise: 6000, // ₹60 / hour
  pickup_rate_paise_per_min: 100, // ₹1 / minute
  day_halt_enabled: true,
  day_halt_amount_paise: 50000, // ₹500 / halt
};
const min = (m: number) => Math.round(m * 60);
const fare = (pickupMin: number, rideMin: number, halts = 0, r = rates) =>
  calculateFare({ pickup_seconds: min(pickupMin), ride_seconds: min(rideMin), day_halt_count: halts }, r);

describe('Ride pricing engine', () => {
  const exact: [number, number][] = [
    [40, 4000],
    [60, 6000],
    [90, 9000],
    [40.5, 4050], // 40 min 30 s = ₹40.50
    [45.25, 4525], // 45 min 15 s = ₹45.25
    [60.5, 6050],
  ];
  for (const [rideMin, paise] of exact) {
    it(`ride of ${rideMin} min costs ${paise} paise`, () => {
      expect(fare(0, rideMin).ride_fare_paise).toBe(paise);
    });
  }

  it('estimate: 15 min pickup + 60 min ride = ₹75', () => {
    expect(fare(15, 60)).toEqual({
      pickup_fare_paise: 1500,
      ride_fare_paise: 6000,
      day_halt_fare_paise: 0,
      total_fare_paise: 7500,
    });
  });

  it('final: ₹15 pickup + 210 min active ride + 1 halt', () => {
    expect(fare(15, 210, 1).total_fare_paise).toBe(1500 + 21000 + 50000);
  });

  it('charges each halt separately', () => {
    expect(fare(0, 180, 2).total_fare_paise).toBe(18000 + 100000);
  });

  it('adds nothing for halts when day-halt charging is off', () => {
    expect(fare(0, 60, 3, { ...rates, day_halt_enabled: false }).day_halt_fare_paise).toBe(0);
  });

  it('rounds to the nearest paisa and the breakdown adds up', () => {
    const r = calculateFare({ pickup_seconds: 7, ride_seconds: 1, day_halt_count: 0 }, rates);
    expect(r.ride_fare_paise).toBe(2); // 1.67 paise
    expect(r.pickup_fare_paise).toBe(12); // 11.67 paise
    expect(r.total_fare_paise).toBe(r.pickup_fare_paise + r.ride_fare_paise + r.day_halt_fare_paise);
  });

  it('rejects negative or fractional durations', () => {
    expect(() => calculateFare({ pickup_seconds: -1, ride_seconds: 0, day_halt_count: 0 }, rates)).toThrow();
    expect(() => calculateFare({ pickup_seconds: 0, ride_seconds: 1.5, day_halt_count: 0 }, rates)).toThrow();
  });
});
