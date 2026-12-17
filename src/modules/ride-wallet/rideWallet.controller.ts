// src/modules/ride-wallet/rideWallet.controller.ts
import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import config from '../../config';
import { successResponse } from '../../shared/errorHandler';
import { logger } from '../../shared/logger';
import { RideWalletAdminRepository } from './rideWallet.repository';

export const RideWalletAdminController = {
  async getPlans(req: Request, res: Response, next: NextFunction) {
    try {
      const includeInactive = req.query.includeInactive !== 'false';
      const plans = await RideWalletAdminRepository.getPlans(includeInactive);
      return successResponse(res, 200, 'Ride recharge plans fetched successfully', { plans });
    } catch (err) {
      next(err);
    }
  },

  async createPlan(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await RideWalletAdminRepository.createPlan(req.body);
      return successResponse(res, 201, 'Ride recharge plan created successfully', { plan });
    } catch (err) {
      next(err);
    }
  },

  async updatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await RideWalletAdminRepository.updatePlan(Number(req.params.id), req.body);
      if (!plan) return res.status(404).json({ success: false, message: 'Recharge plan not found' });
      return successResponse(res, 200, 'Ride recharge plan updated successfully', { plan });
    } catch (err) {
      next(err);
    }
  },

  async togglePlanStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await RideWalletAdminRepository.togglePlanStatus(
        Number(req.params.id),
        Boolean(req.body.is_active)
      );
      if (!plan) return res.status(404).json({ success: false, message: 'Recharge plan not found' });
      return successResponse(res, 200, 'Ride recharge plan status updated', { plan });
    } catch (err) {
      next(err);
    }
  },

  async getConfig(_req: Request, res: Response, next: NextFunction) {
    try {
      const cfg = await RideWalletAdminRepository.getConfig();
      return successResponse(res, 200, 'Ride wallet config fetched', { config: cfg });
    } catch (err) {
      next(err);
    }
  },

  async updateConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const cfg = await RideWalletAdminRepository.updateConfig(req.body);
      return successResponse(res, 200, 'Ride wallet config updated', { config: cfg });
    } catch (err) {
      next(err);
    }
  },

  async getPayments(req: Request, res: Response, next: NextFunction) {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const status = String(req.query.status || 'ALL');
      const search = String(req.query.search || '');
      const data = await RideWalletAdminRepository.getRechargePayments(page, limit, status, search);
      return successResponse(res, 200, 'Ride recharge payments fetched', data);
    } catch (err) {
      next(err);
    }
  },

  async getWalletsOverview(req: Request, res: Response, next: NextFunction) {
    try {
      const page = Number(req.query.page) || 1;
      const limit = Number(req.query.limit) || 20;
      const search = String(req.query.search || '');
      const balanceFilter = String(req.query.balanceFilter || 'ALL') as any;
      const data = await RideWalletAdminRepository.getWalletsOverview(
        page,
        limit,
        search,
        balanceFilter
      );
      return successResponse(res, 200, 'Driver ride wallets overview fetched', data);
    } catch (err) {
      next(err);
    }
  },

  async getGlobalTransactions(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await RideWalletAdminRepository.getGlobalTransactions({
        page: Number(req.query.page) || 1,
        limit: Number(req.query.limit) || 20,
        search: String(req.query.search || ''),
        type: String(req.query.type || 'ALL'),
        source: String(req.query.source || 'ALL'),
        driverId: req.query.driverId ? String(req.query.driverId) : undefined,
      });
      return successResponse(res, 200, 'Ride wallet transactions fetched', data);
    } catch (err) {
      next(err);
    }
  },

  async getDriverWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = String(req.params.driverId);
      const limit = Number(req.query.limit) || 50;
      const offset = Number(req.query.offset) || 0;
      const data = await RideWalletAdminRepository.getDriverWalletDetails(driverId, limit, offset);
      return successResponse(res, 200, 'Driver ride wallet fetched', data);
    } catch (err) {
      next(err);
    }
  },

  async adjustDriverWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const driverId = String(req.params.driverId);
      const adminId = (req as any).user?.id;
      const { adjustment_type, amount, reason, idempotency_key } = req.body;

      // Prefer forwarding through User-Driver API so real-time Socket.IO WALLET_UPDATED events are emitted
      if (config.userDriverApiUrl && config.internalServiceApiKey) {
        try {
          const resp = await axios.post(
            `${config.userDriverApiUrl}/api/admin/ride-wallet/adjust`,
            {
              driver_id: driverId,
              adjustment_type,
              amount,
              reason,
              ...(idempotency_key ? { idempotency_key } : {}),
            },
            {
              headers: {
                'x-api-key': config.internalServiceApiKey,
                ...(adminId ? { 'x-admin-id': String(adminId) } : {}),
              },
              timeout: 8000,
            }
          );
          return res.status(resp.status).json(resp.data);
        } catch (proxyErr: any) {
          if (proxyErr?.response) {
            return res.status(proxyErr.response.status).json(proxyErr.response.data);
          }
          logger.warn(
            `Driver API unavailable for adjust relay, falling back to local DB transaction: ${proxyErr?.message}`
          );
        }
      }

      const result = await RideWalletAdminRepository.adjustDriverWallet({
        driverId,
        adjustmentType: adjustment_type,
        amount: Number(amount),
        reason,
        adminId,
        idempotencyKey: idempotency_key,
      });

      return successResponse(res, 200, 'Driver ride wallet adjusted', result);
    } catch (err) {
      next(err);
    }
  },
};
