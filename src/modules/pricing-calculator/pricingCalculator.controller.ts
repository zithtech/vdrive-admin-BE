import { Request, Response, NextFunction } from 'express';
import { PricingCalculatorService } from './pricingCalculator.service';
import { PricingCalculatorValidator } from './pricingCalculator.validator';
import { EstimateService, type EstimateRequest } from '../ride-pricing/estimate.service';
import { RoutingService, type LatLng } from '../ride-pricing/routing.service';

const point = (lat?: number, lng?: number): LatLng | null =>
  typeof lat === 'number' && typeof lng === 'number' ? { lat, lng } : null;

const toEstimateRequest = (v: any): EstimateRequest => ({
  distance_km: v.distance_km,
  duration_min: v.duration_min,
  pickup: point(v.pickup_lat, v.pickup_lng),
  drop: point(v.drop_lat, v.drop_lng),
  driver_location: point(v.driver_lat, v.driver_lng),
  trip_type: v.trip_type,
  is_outstation: v.is_outstation,
  days: v.days,
  driver_type: v.driver_type,
});

const fail = (res: Response, next: NextFunction, error: any) =>
  error?.statusCode ? res.status(error.statusCode).json({ error: error.message }) : next(error);

export const PricingCalculatorController = {
  /**
   * Fare quote used by the booking API. Exactly one pricing system answers: the live time-based
   * version if there is one, otherwise the old distance-based rules. The response shape is the same.
   */
  async calculateAllTypes(req: Request, res: Response, next: NextFunction) {
    try {
      const { error, value } = PricingCalculatorValidator.calculateAllTypes.validate(req.body);
      if (error) {
        return res.status(422).json({ error: 'Validation Error', message: error.details[0].message });
      }

      const live = await EstimateService.liveConfig();
      if (live) {
        const request = toEstimateRequest(value);
        const estimate = await EstimateService.estimate(request, live);
        return res.status(200).json(EstimateService.toLegacyShape(estimate, request));
      }

      const result = await PricingCalculatorService.calculateAllTypes(value);
      res.status(200).json({ ...result, pricing_model: 'legacy' });
    } catch (error: any) {
      fail(res, next, error);
    }
  },

  /** Time-based estimate snapshot (new shape). 409 while the old pricing is still live. */
  async estimate(req: Request, res: Response, next: NextFunction) {
    try {
      const { error, value } = PricingCalculatorValidator.estimate.validate(req.body);
      if (error) {
        return res.status(422).json({ error: 'Validation Error', message: error.details[0].message });
      }
      const live = await EstimateService.liveConfig();
      if (!live) {
        return res.status(409).json({ error: 'No time-based pricing version is live', pricing_model: 'legacy' });
      }
      res.status(200).json({ success: true, data: await EstimateService.estimate(toEstimateRequest(value), live) });
    } catch (error: any) {
      fail(res, next, error);
    }
  },

  /** Distance/duration for one leg. Used to lock a trip's pickup allowance at its own (booked) rates. */
  async route(req: Request, res: Response, next: NextFunction) {
    try {
      const { error, value } = PricingCalculatorValidator.route.validate(req.body);
      if (error) {
        return res.status(422).json({ error: 'Validation Error', message: error.details[0].message });
      }
      const data = await RoutingService.estimate({
        from: { lat: value.from_lat, lng: value.from_lng },
        to: { lat: value.to_lat, lng: value.to_lng },
      });
      res.status(200).json({ success: true, data });
    } catch (error: any) {
      fail(res, next, error);
    }
  },
};
