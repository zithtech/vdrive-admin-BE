import { Request, Response, NextFunction } from 'express';
import { forwardRequest } from '../../shared/forwardRequest';
import config from '../../config';

export const SosManagementController = {
  async getActiveSos(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async resolveSos(req: Request, res: Response, next: NextFunction) {
    // This will forward the resolve request to the User-Driver API (1234)
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
  async getHistory(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
  // Handling: who is on it, progress notes, and the activity timeline.
  // The admin is identified downstream by the x-admin-id header forwardRequest adds.
  async acknowledgeSos(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
  async addNote(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
  async getLogs(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
};
