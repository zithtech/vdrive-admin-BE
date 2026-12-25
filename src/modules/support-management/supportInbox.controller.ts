import { Request, Response, NextFunction } from 'express';
import axios from 'axios';
import config from '../../config';
import { notifyUserBackend } from '../../shared/eventBus';
import { getIO } from '../../services/socket';
import { logger } from '../../shared/logger';
import { SupportManagementRepository } from './supportManagement.repository';
import { SupportInboxRepository, type SupportSide } from './supportInbox.repository';

const sideOf = (req: Request): SupportSide => (req.params.side === 'user' ? 'user' : 'driver');
const adminIdOf = (req: Request): string => (req as Request & { user?: { id: string } }).user?.id as string;

/** Keeps every open admin inbox in step (so two people don't answer the same ticket). */
const broadcast = (side: SupportSide, ticket: unknown, by?: string) => {
  try {
    getIO().to('admin').emit('ADMIN_SUPPORT_TICKET_UPDATED', { side, ticket, by });
  } catch (err) {
    logger.warn(`Support inbox broadcast skipped: ${(err as Error).message}`);
  }
};

export const SupportInboxController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const side: SupportSide = req.query.side === 'user' ? 'user' : 'driver';
      const page = Math.max(1, parseInt(req.query.page as string) || 1);
      const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit as string) || 500));
      const status = (req.query.status as string) || undefined;
      const result = await SupportInboxRepository.list(side, { limit, offset: (page - 1) * limit, status });
      return res.status(200).json({ success: true, data: { tickets: result.tickets, pagination: { page, limit, total: result.total } } });
    } catch (error) {
      next(error);
    }
  },

  async get(req: Request, res: Response, next: NextFunction) {
    try {
      const ticket = await SupportInboxRepository.findById(sideOf(req), req.params.id as string);
      if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });
      return res.status(200).json({ success: true, data: ticket });
    } catch (error) {
      next(error);
    }
  },

  async counts(_req: Request, res: Response, next: NextFunction) {
    try {
      return res.status(200).json({ success: true, data: await SupportInboxRepository.counts() });
    } catch (error) {
      next(error);
    }
  },

  async agents(_req: Request, res: Response, next: NextFunction) {
    try {
      const [agents, load] = await Promise.all([SupportInboxRepository.agents(), SupportInboxRepository.openLoad()]);
      const byId = new Map(load.map((l) => [l.assigned_to, l.open_count]));
      return res.status(200).json({ success: true, data: agents.map((a) => ({ ...a, open_count: byId.get(a.id) || 0 })) });
    } catch (error) {
      next(error);
    }
  },

  async manage(req: Request, res: Response, next: NextFunction) {
    try {
      const side = sideOf(req);
      const id = req.params.id as string;
      const patch = { ...req.body };
      if (patch.assigned_to === 'me') patch.assigned_to = adminIdOf(req);

      const ticket = await SupportInboxRepository.manage(side, id, patch);
      if (!ticket) {
        const exists = await SupportInboxRepository.exists(side, id);
        return exists
          ? res.status(409).json({ success: false, message: 'This ticket is already resolved or closed.' })
          : res.status(404).json({ success: false, message: 'Ticket not found' });
      }
      broadcast(side, ticket, adminIdOf(req));
      return res.status(200).json({ success: true, data: ticket });
    } catch (error) {
      next(error);
    }
  },

  async markRead(req: Request, res: Response, next: NextFunction) {
    try {
      const side = sideOf(req);
      const id = req.params.id as string;
      const marked = await SupportInboxRepository.markRead(side, id);
      if (marked > 0) {
        try {
          getIO().to('admin').emit('ADMIN_SUPPORT_TICKET_READ', { side, ticketId: id, by: adminIdOf(req) });
        } catch {
          // socket not ready — the next refresh shows it
        }
      }
      return res.status(200).json({ success: true, data: { marked } });
    } catch (error) {
      next(error);
    }
  },

  async resolve(req: Request, res: Response, next: NextFunction) {
    try {
      const side = sideOf(req);
      const id = req.params.id as string;
      const notes = typeof req.body?.admin_notes === 'string' ? req.body.admin_notes.trim() : null;
      const ticket = await SupportInboxRepository.resolve(side, id, adminIdOf(req), notes);
      if (!ticket) {
        const exists = await SupportInboxRepository.exists(side, id);
        return exists
          ? res.status(409).json({ success: false, message: 'This ticket is already resolved or closed.' })
          : res.status(404).json({ success: false, message: 'Ticket not found' });
      }

      // Same side effects as the old status endpoints: the app leaves live chat and goes back to the bot.
      notifyUserBackend('TICKET_RESOLVED', { ticketId: id });
      if (side === 'user' && ticket.user_id) {
        try {
          const fcmToken = await SupportManagementRepository.getUserFcmToken(ticket.user_id);
          if (fcmToken) {
            await axios.post(
              `${config.userDriverApiUrl}/api/notifications/internal/send`,
              {
                userId: ticket.user_id,
                title: 'Ticket Updated',
                body: 'Status changed to resolved.',
                data: { type: 'USER_TICKET_STATUS_UPDATE', ticketId: id },
              },
              { headers: { 'x-api-key': config.internalServiceApiKey } }
            );
          }
        } catch (error) {
          logger.error(`Failed to send user notification: ${(error as Error).message}`);
        }
      }

      broadcast(side, ticket, adminIdOf(req));
      return res.status(200).json({ success: true, data: ticket });
    } catch (error) {
      next(error);
    }
  },
};
