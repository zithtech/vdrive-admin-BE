import { Request, Response, NextFunction } from 'express';
import { getIO } from '../../services/socket';
import { logger } from '../../shared/logger';
import { CallManagementRepository } from './callManagement.repository';
import {
  ExotelError,
  checkWebhookToken,
  connectCall,
  fetchRecording,
  isExotelConfigured,
  isExotelWebhookReady,
  last10,
  readOutboundResult,
  statusCallbackUrl,
} from '../../services/exotel';
import config from '../../config';

const adminIdOf = (req: Request): string => (req as Request & { user?: { id: string } }).user?.id as string;

/** Keeps every open call desk in step (so two people don't ring the same person back). */
const broadcast = (kind: 'call' | 'callback', id: string, by: string) => {
  try {
    getIO().to('admin').emit('ADMIN_SUPPORT_CALLS_UPDATED', { kind, id, by });
  } catch (err) {
    logger.warn(`Call desk broadcast skipped: ${(err as Error).message}`);
  }
};

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export const CallManagementController = {
  async summary(req: Request, res: Response, next: NextFunction) {
    try {
      return res.status(200).json({ success: true, data: await CallManagementRepository.summary(adminIdOf(req)) });
    } catch (error) {
      next(error);
    }
  },

  async listCalls(req: Request, res: Response, next: NextFunction) {
    try {
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit as string) || 50));
      const mine = req.query.mine === 'true';
      const result = await CallManagementRepository.listCalls({
        limit,
        offset: (page - 1) * limit,
        q: str(req.query.q),
        outcome: str(req.query.outcome),
        party: str(req.query.party),
        from: str(req.query.from),
        to: str(req.query.to),
        handledBy: mine ? adminIdOf(req) : undefined,
      });
      return res.status(200).json({ success: true, data: { calls: result.calls, pagination: { page, limit, total: result.total } } });
    } catch (error) {
      next(error);
    }
  },

  async logCall(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      if (req.body.callback_id) {
        const status = await CallManagementRepository.callbackExists(req.body.callback_id);
        if (!status) return res.status(404).json({ success: false, message: 'Callback not found' });
        if (status !== 'pending') return res.status(409).json({ success: false, message: 'This callback is already closed' });
      }
      const { callId, callbackIds } = await CallManagementRepository.logCall(req.body, adminId);
      const call = await CallManagementRepository.findCall(callId);
      broadcast('call', callId, adminId);
      for (const id of callbackIds) broadcast('callback', id, adminId);
      return res.status(201).json({ success: true, message: 'Call logged', data: { call, callbackIds } });
    } catch (error) {
      next(error);
    }
  },

  async updateCall(req: Request, res: Response, next: NextFunction) {
    try {
      const call = await CallManagementRepository.updateCall(req.params.id as string, req.body);
      if (!call) return res.status(404).json({ success: false, message: 'Call not found' });
      broadcast('call', call.id, adminIdOf(req));
      return res.status(200).json({ success: true, message: 'Call updated', data: call });
    } catch (error) {
      next(error);
    }
  },

  async listCallbacks(req: Request, res: Response, next: NextFunction) {
    try {
      const status = str(req.query.status) || 'pending';
      const limit = Math.min(500, Math.max(1, parseInt(req.query.limit as string) || 200));
      const callbacks = await CallManagementRepository.listCallbacks({
        status,
        q: str(req.query.q),
        assignedTo: req.query.mine === 'true' ? adminIdOf(req) : undefined,
        limit,
      });
      return res.status(200).json({ success: true, data: callbacks });
    } catch (error) {
      next(error);
    }
  },

  async createCallback(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      const body = { ...req.body, assigned_to: req.body.assigned_to === 'me' ? adminId : req.body.assigned_to };
      const callback = await CallManagementRepository.createCallback(body, adminId);
      broadcast('callback', callback.id, adminId);
      return res.status(201).json({ success: true, message: 'Callback booked', data: callback });
    } catch (error) {
      next(error);
    }
  },

  async updateCallback(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      const id = req.params.id as string;
      const status = await CallManagementRepository.callbackExists(id);
      if (!status) return res.status(404).json({ success: false, message: 'Callback not found' });
      if (status !== 'pending') return res.status(409).json({ success: false, message: 'This callback is already closed' });
      const body = { ...req.body, assigned_to: req.body.assigned_to === 'me' ? adminId : req.body.assigned_to };
      const callback = await CallManagementRepository.updateCallback(id, body, adminId);
      broadcast('callback', id, adminId);
      return res.status(200).json({ success: true, message: 'Callback updated', data: callback });
    } catch (error) {
      next(error);
    }
  },

  async lookup(req: Request, res: Response, next: NextFunction) {
    try {
      const q = str(req.query.q);
      if (!q || q.length < 2) return res.status(200).json({ success: true, data: [] });
      return res.status(200).json({ success: true, data: await CallManagementRepository.lookup(q) });
    } catch (error) {
      next(error);
    }
  },

  async personHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const party = req.params.party === 'user' ? 'user' : 'driver';
      return res.status(200).json({ success: true, data: await CallManagementRepository.personHistory(party, req.params.id as string) });
    } catch (error) {
      next(error);
    }
  },
  async getCall(req: Request, res: Response, next: NextFunction) {
    try {
      const call = await CallManagementRepository.findCall(req.params.id as string);
      if (!call) return res.status(404).json({ success: false, message: 'Call not found' });
      return res.status(200).json({ success: true, data: call });
    } catch (error) {
      next(error);
    }
  },

  /** Is click-to-call available, and which phone rings for this admin. */
  async provider(req: Request, res: Response, next: NextFunction) {
    try {
      const myPhone = await CallManagementRepository.adminPhone(adminIdOf(req));
      return res.status(200).json({
        success: true,
        data: {
          provider: 'exotel',
          configured: isExotelConfigured(),
          callerId: isExotelConfigured() ? config.exotel.callerId : null,
          statusUpdates: !!statusCallbackUrl(),
          inboundReady: isExotelWebhookReady(),
          myPhone,
        },
      });
    } catch (error) {
      next(error);
    }
  },

  async setMyPhone(req: Request, res: Response, next: NextFunction) {
    try {
      await CallManagementRepository.setAdminPhone(adminIdOf(req), req.body.phone);
      return res.status(200).json({ success: true, message: 'Phone saved', data: { myPhone: req.body.phone } });
    } catch (error) {
      next(error);
    }
  },

  /** Click-to-call: Exotel rings the admin's phone, then connects the driver / rider. */
  async dial(req: Request, res: Response, next: NextFunction) {
    const adminId = adminIdOf(req);
    let callId: string | null = null;
    try {
      if (!isExotelConfigured()) return res.status(503).json({ success: false, message: 'Calling through Exotel is not set up yet' });
      const agentPhone = await CallManagementRepository.adminPhone(adminId);
      if (!agentPhone || last10(agentPhone).length < 10) {
        return res.status(400).json({ success: false, code: 'NO_AGENT_PHONE', message: 'Add your phone number first — Exotel rings it before connecting the call' });
      }
      let reason = req.body.reason as string | undefined;
      if (req.body.callback_id) {
        const cb = await CallManagementRepository.findCallback(req.body.callback_id);
        if (!cb) return res.status(404).json({ success: false, message: 'Callback not found' });
        if (cb.status !== 'pending') return res.status(409).json({ success: false, message: 'This callback is already closed' });
        reason = reason || cb.reason;
      }
      callId = await CallManagementRepository.startProviderCall({ ...req.body, reason: reason || 'general' }, adminId, agentPhone);
      const placed = await connectCall({ agentPhone, customerPhone: req.body.phone_number, customField: callId });
      await CallManagementRepository.setProviderCall(callId, placed.sid, placed.status);
      const call = await CallManagementRepository.findCall(callId);
      broadcast('call', callId, adminId);
      return res.status(201).json({ success: true, message: 'Calling your phone…', data: call });
    } catch (error) {
      if (callId) await CallManagementRepository.deleteCall(callId).catch(() => undefined);
      if (error instanceof ExotelError) {
        logger.warn(`Exotel dial failed: ${error.message}`);
        return res.status(error.status).json({ success: false, message: error.message });
      }
      next(error);
    }
  },

  /** Record how a provider call or an answered inbound call went. */
  async completeCall(req: Request, res: Response, next: NextFunction) {
    try {
      const adminId = adminIdOf(req);
      const id = req.params.id as string;
      const outcome = await CallManagementRepository.callOutcome(id);
      if (!outcome) return res.status(404).json({ success: false, message: 'Call not found' });
      if (outcome !== 'in_progress') return res.status(409).json({ success: false, message: 'This call already has a result' });
      const done = await CallManagementRepository.completeCall(id, req.body, adminId);
      if (!done) return res.status(409).json({ success: false, message: 'This call already has a result' });
      const call = await CallManagementRepository.findCall(id);
      broadcast('call', id, adminId);
      for (const cb of done.callbackIds) broadcast('callback', cb, adminId);
      return res.status(200).json({ success: true, message: 'Call saved', data: { call, callbackIds: done.callbackIds } });
    } catch (error) {
      next(error);
    }
  },

  /** Streams a call recording through the API so provider credentials stay on the server. */
  async recording(req: Request, res: Response, next: NextFunction) {
    try {
      const url = await CallManagementRepository.recordingUrl(req.params.id as string);
      if (!url) return res.status(404).json({ success: false, message: 'No recording for this call' });
      const upstream = await fetchRecording(url);
      res.setHeader('Content-Type', (upstream.headers['content-type'] as string) || 'audio/mpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      upstream.data.pipe(res);
    } catch (error) {
      if (error instanceof ExotelError) return res.status(error.status).json({ success: false, message: error.message });
      logger.warn(`Recording fetch failed: ${(error as Error).message}`);
      if (!res.headersSent) return res.status(502).json({ success: false, message: "Couldn't fetch the recording" });
      next(error);
    }
  },
};

/** Public webhooks called by Exotel. Protected by EXOTEL_WEBHOOK_TOKEN in the URL. */
export const TelephonyWebhookController = {
  /** StatusCallback for calls placed with the Connect API (JSON or form body). */
  async exotelStatus(req: Request, res: Response) {
    if (!checkWebhookToken(req.query.token)) return res.status(404).end();
    try {
      const body = (req.body || {}) as Record<string, unknown>;
      const sid = String(body.CallSid || '');
      if (!sid) return res.status(200).json({ ok: true });
      const updated = await CallManagementRepository.applyOutboundStatus(sid, readOutboundResult(body));
      if (updated) {
        broadcast('call', updated.id, 'exotel');
        if (updated.callbackId) broadcast('callback', updated.callbackId, 'exotel');
      }
      return res.status(200).json({ ok: true });
    } catch (err) {
      logger.error(`Exotel status webhook failed: ${(err as Error).message}`);
      return res.status(200).json({ ok: false }); // don't make Exotel retry forever
    }
  },

  /**
   * Passthru applet for the support line flow (put it after the Connect applet).
   * Exotel sends a GET with CallSid, CallFrom, DialCallStatus, DialWhomNumber, DialCallDuration, RecordingUrl.
   */
  async exotelInbound(req: Request, res: Response) {
    if (!checkWebhookToken(req.query.token)) return res.status(404).end();
    try {
      const q = { ...(req.query as Record<string, unknown>), ...((req.body || {}) as Record<string, unknown>) };
      const sid = String(q.CallSid || '');
      const from = String(q.CallFrom || q.From || '');
      if (!sid || !from) return res.status(200).send('OK');
      const status = String(q.DialCallStatus || q.CallStatus || '').toLowerCase();
      const duration = Number(q.DialCallDuration || 0) || null;
      const answered = status === 'completed' && (duration ?? 0) > 0;
      const recordingUrl = typeof q.RecordingUrl === 'string' && q.RecordingUrl ? q.RecordingUrl : null;
      const result = await CallManagementRepository.recordInbound({
        sid,
        from,
        answered,
        status: status || 'unknown',
        durationSeconds: answered ? duration : null,
        recordingUrl,
        agentDigits: last10(String(q.DialWhomNumber || '')),
      });
      broadcast('call', result.callId, 'exotel');
      if (result.callbackId) broadcast('callback', result.callbackId, 'exotel');
      return res.status(200).send('OK');
    } catch (err) {
      logger.error(`Exotel inbound webhook failed: ${(err as Error).message}`);
      return res.status(200).send('OK');
    }
  },
};
