// src/modules/main-wallet/mainWallet.controller.ts
import { NextFunction, Request, Response } from 'express';
import axios from 'axios';
import config from '../../config';
import { successResponse } from '../../shared/errorHandler';
import { logger } from '../../shared/logger';
import { MainWalletRepository, type BalanceFilter, type Direction } from './mainWallet.repository';

const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);

/** Shown when the booking API can't be asked (defaults match the booking API's). */
const DEFAULT_LIMITS = {
  maxPerAdjustment: 10000,
  maxCreditPerDriverPerDay: 25000,
  reasons: {
    COMPENSATION: 'Compensation',
    REFUND: 'Refund',
    PAYMENT_ISSUE: 'Payment issue (paid but not credited)',
    PROMOTION: 'Bonus / promotion',
    CORRECTION: 'Correction of a wrong entry',
    OTHER: 'Other',
  },
};

const bookingApi = (path: string) => `${config.userDriverApiUrl}/api/admin/main-wallet${path}`;
const serviceHeaders = (adminId?: string) => ({
  'x-api-key': config.internalServiceApiKey,
  ...(adminId ? { 'x-admin-id': String(adminId) } : {}),
});

export const MainWalletController = {
  async getWallets(req: Request, res: Response, next: NextFunction) {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await MainWalletRepository.getWallets({
        page: num(q.page, 1),
        limit: Math.min(num(q.limit, 20), 100),
        search: q.search,
        balance: (q.balance as BalanceFilter) || 'ALL',
      });
      return successResponse(res, 200, 'Main wallets fetched successfully', result);
    } catch (err) {
      next(err);
    }
  },

  async getTransactions(req: Request, res: Response, next: NextFunction) {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await MainWalletRepository.getTransactions({
        page: num(q.page, 1),
        limit: Math.min(num(q.limit, 20), 100),
        search: q.search,
        type: q.type,
        direction: (q.direction as Direction) || 'ALL',
        driverId: q.driver_id,
      });
      return successResponse(res, 200, 'Main wallet transactions fetched successfully', result);
    } catch (err) {
      next(err);
    }
  },

  async getDriverWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const wallet = await MainWalletRepository.getDriverWallet(String(req.params.driverId));
      if (!wallet) return res.status(404).json({ success: false, statusCode: 404, message: 'Driver not found' });
      return successResponse(res, 200, 'Driver main wallet fetched successfully', wallet);
    } catch (err) {
      next(err);
    }
  },

  async getAdjustments(req: Request, res: Response, next: NextFunction) {
    try {
      const q = req.query as Record<string, string | undefined>;
      const result = await MainWalletRepository.listAdjustments({
        page: num(q.page, 1),
        limit: Math.min(num(q.limit, 20), 100),
        search: q.search,
        type: (q.type as 'ALL' | 'CREDIT' | 'DEBIT') || 'ALL',
      });
      return successResponse(res, 200, 'Main wallet adjustments fetched successfully', result);
    } catch (err) {
      next(err);
    }
  },

  async getLimits(_req: Request, res: Response) {
    try {
      const resp = await axios.get(bookingApi('/limits'), { headers: serviceHeaders(), timeout: 5000 });
      return successResponse(res, 200, 'Main wallet adjustment limits', resp.data?.data ?? DEFAULT_LIMITS);
    } catch {
      return successResponse(res, 200, 'Main wallet adjustment limits (defaults)', DEFAULT_LIMITS);
    }
  },

  /**
   * Add money to (or take money back from) a driver's main wallet.
   * The booking API is the only place that moves the money, so there is deliberately no local
   * fallback: if it can't be reached the admin gets an error and nothing changes.
   */
  async adjust(req: Request, res: Response, next: NextFunction) {
    const adminId = (req as any).user?.id as string | undefined;
    if (!config.internalServiceApiKey) {
      return res.status(503).json({
        success: false,
        statusCode: 503,
        message: 'Wallet adjustments are not configured (INTERNAL_SERVICE_API_KEY is missing).',
      });
    }
    try {
      const resp = await axios.post(
        bookingApi('/adjust'),
        { ...req.body, driver_id: String(req.params.driverId) },
        { headers: serviceHeaders(adminId), timeout: 10000 }
      );
      return res.status(resp.status).json(resp.data);
    } catch (err: any) {
      if (err?.response) return res.status(err.response.status).json(err.response.data);
      logger.error(`Main wallet adjust: booking API unreachable: ${err?.message}`);
      // A timeout may still have succeeded on the other side: the same idempotency key makes a retry safe.
      return res.status(503).json({
        success: false,
        statusCode: 503,
        message: 'Could not reach the wallet service. Nothing was changed if this keeps failing; retrying is safe.',
      });
    }
  },
};
