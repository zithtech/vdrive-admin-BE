import { NextFunction, Response } from 'express';
import { successResponse } from '../../shared/errorHandler';
import type { AuthenticatedRequest } from '../../shared/authorization';
import { RidePricingService } from './ridePricing.service';

const actor = (req: AuthenticatedRequest) => req.user?.id ?? null;

type Handler = (req: AuthenticatedRequest, res: Response) => Promise<void>;
const wrap =
  (fn: Handler) =>
  async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      next(err);
    }
  };

const RidePricingController = {
  overview: wrap(async (_req, res) => {
    successResponse(res, 200, 'Ride pricing overview fetched', await RidePricingService.getOverview());
  }),

  list: wrap(async (req, res) => {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    successResponse(res, 200, 'Ride pricing versions fetched', await RidePricingService.list(page, limit));
  }),

  history: wrap(async (req, res) => {
    const limit = Number(req.query.limit) || 50;
    const configId = (req.query.config_id as string) || undefined;
    successResponse(res, 200, 'Ride pricing history fetched', await RidePricingService.history(limit, configId));
  }),

  getById: wrap(async (req, res) => {
    successResponse(res, 200, 'Ride pricing version fetched', await RidePricingService.getById(req.params.id));
  }),

  create: wrap(async (req, res) => {
    successResponse(res, 201, 'Draft pricing version created', await RidePricingService.createDraft(req.body, actor(req)));
  }),

  update: wrap(async (req, res) => {
    successResponse(
      res,
      200,
      'Draft pricing version updated',
      await RidePricingService.updateDraft(req.params.id, req.body, actor(req))
    );
  }),

  remove: wrap(async (req, res) => {
    await RidePricingService.deleteDraft(req.params.id, actor(req));
    successResponse(res, 200, 'Draft pricing version deleted', null);
  }),

  activate: wrap(async (req, res) => {
    successResponse(res, 200, 'Pricing version is now live', await RidePricingService.activate(req.params.id, actor(req)));
  }),

  deactivate: wrap(async (req, res) => {
    successResponse(
      res,
      200,
      'Pricing version deactivated; old pricing is live again',
      await RidePricingService.deactivate(req.params.id, actor(req))
    );
  }),

  switchSystem: wrap(async (req, res) => {
    const { system, config_id } = req.body as { system: 'time_based' | 'legacy'; config_id?: string };
    const overview = await RidePricingService.switchSystem(system, config_id ?? null, actor(req));
    successResponse(
      res,
      200,
      overview.live_system === 'time_based' ? 'New time-based pricing is live' : 'Old distance-based pricing is live',
      overview
    );
  }),

  preview: wrap(async (req, res) => {
    successResponse(res, 200, 'Fare preview calculated', await RidePricingService.preview(req.body));
  }),
};

export default RidePricingController;
