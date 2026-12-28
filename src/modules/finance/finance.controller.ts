// src/modules/finance/finance.controller.ts
import { NextFunction, Request, Response } from 'express';
import axios from 'axios';
import config from '../../config';
import { successResponse } from '../../shared/errorHandler';
import { logger } from '../../shared/logger';
import { FinanceRepository, type PartyType } from './finance.repository';

const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback);
const paging = (q: Record<string, string | undefined>) => ({ page: num(q.page, 1), limit: Math.min(num(q.limit, 20), 100) });
const partyType = (v?: string): PartyType | undefined => (v === 'CUSTOMER' || v === 'DRIVER' ? v : undefined);
const notFound = (res: Response, what: string) =>
  res.status(404).json({ success: false, statusCode: 404, message: `${what} not found` });

const read =
  (fn: (req: Request) => Promise<unknown>, message: string, what = 'Record') =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await fn(req);
      if (data === null) return notFound(res, what);
      return successResponse(res, 200, message, data);
    } catch (err) {
      next(err);
    }
  };

/**
 * Sends an admin action to the booking API, the only place that moves money.
 * No local fallback: if it can't be reached the admin gets an error and nothing changes.
 */
const proxy =
  (method: 'get' | 'post' | 'put', path: (req: Request) => string) =>
  async (req: Request, res: Response) => {
    const adminId = (req as any).user?.id as string | undefined;
    if (!config.internalServiceApiKey) {
      return res.status(503).json({
        success: false,
        statusCode: 503,
        message: 'Finance actions are not configured (INTERNAL_SERVICE_API_KEY is missing).',
      });
    }
    try {
      const resp = await axios.request({
        method,
        url: `${config.userDriverApiUrl}/api/admin/finance${path(req)}`,
        data: method === 'get' ? undefined : req.body,
        headers: { 'x-api-key': config.internalServiceApiKey, ...(adminId ? { 'x-admin-id': String(adminId) } : {}) },
        timeout: 10000,
      });
      return res.status(resp.status).json(resp.data);
    } catch (err: any) {
      if (err?.response) return res.status(err.response.status).json(err.response.data);
      logger.error(`Finance ${method.toUpperCase()} ${path(req)}: booking API unreachable: ${err?.message}`);
      return res.status(503).json({
        success: false,
        statusCode: 503,
        message: 'Could not reach the finance service. Check the record before retrying.',
      });
    }
  };

const id = (req: Request) => encodeURIComponent(String(req.params.id));

export const FinanceController = {
  summary: read(() => FinanceRepository.summary(), 'Finance summary'),

  listPenalties: read((req) => {
    const q = req.query as Record<string, string | undefined>;
    return FinanceRepository.listPenalties({
      ...paging(q),
      status: q.status,
      partyType: partyType(q.party_type),
      partyId: q.party_id,
      search: q.search,
    });
  }, 'Penalties'),
  getPenalty: read((req) => FinanceRepository.getPenalty(String(req.params.id)), 'Penalty', 'Penalty'),

  listRefunds: read((req) => {
    const q = req.query as Record<string, string | undefined>;
    return FinanceRepository.listRefunds({
      ...paging(q),
      status: q.status,
      partyType: partyType(q.party_type),
      partyId: q.party_id,
      search: q.search,
    });
  }, 'Refunds'),
  getRefund: read((req) => FinanceRepository.getRefund(String(req.params.id)), 'Refund', 'Refund'),

  listCancellations: read((req) => {
    const q = req.query as Record<string, string | undefined>;
    return FinanceRepository.listCancellations({
      ...paging(q),
      decision: q.decision,
      stage: q.stage,
      cancelledBy: q.cancelled_by,
      search: q.search,
      from: q.from,
      to: q.to,
    });
  }, 'Cancellations'),

  listAudit: read((req) => {
    const q = req.query as Record<string, string | undefined>;
    return FinanceRepository.listAudit({ ...paging(q), entityType: q.entity_type, action: q.action });
  }, 'Finance audit log'),

  party: read(
    (req) => FinanceRepository.party(String(req.params.partyType).toUpperCase() as PartyType, String(req.params.partyId)),
    'Finance overview',
    'Person'
  ),

  searchPeople: read((req) => {
    const q = req.query as Record<string, string | undefined>;
    return FinanceRepository.searchPeople(partyType(q.party_type) || 'CUSTOMER', q.search || '');
  }, 'People'),
  partyTrips: read(
    (req) =>
      FinanceRepository.partyTrips(String(req.params.partyType).toUpperCase() as PartyType, String(req.params.partyId)),
    'Trips'
  ),

  // Writes: penalties
  approvePenalty: proxy('post', (req) => `/penalties/${id(req)}/approve`),
  rejectPenalty: proxy('post', (req) => `/penalties/${id(req)}/reject`),
  waivePenalty: proxy('post', (req) => `/penalties/${id(req)}/waive`),
  reversePenalty: proxy('post', (req) => `/penalties/${id(req)}/reverse`),

  // Writes: refunds (always into a wallet)
  createRefund: proxy('post', () => `/refunds`),
  approveRefund: proxy('post', (req) => `/refunds/${id(req)}/approve`),
  rejectRefund: proxy('post', (req) => `/refunds/${id(req)}/reject`),

  // Settings and cancellation policy
  getConfig: proxy('get', () => `/config`),
  updateConfig: proxy('put', () => `/config`),
  listPolicies: proxy('get', () => `/policies`),
  publishPolicy: proxy('post', () => `/policies`),
  // Read-only checks (wallet vs ledger, penalty sums, blocked flags, refund credits).
  reconciliation: proxy('get', () => `/reconciliation`),
};
