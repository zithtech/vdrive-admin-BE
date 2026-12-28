import { Router } from 'express';
import { SupportManagementController } from './supportManagement.controller';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';
import { Joi } from 'celebrate';
import { validateBody, validateParams } from '../../utilities/helper';
import { SupportInboxController } from './supportInbox.controller';

const router = Router();

// All routes require admin authentication
router.use(isAuthenticated);

/* ======================== FAQs ======================== */
router.get(
  '/faqs',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getFaqs
);
router.post(
  '/faqs',
  requirePermission('support_tickets', 'create'),
  SupportManagementController.createFaq
);
router.put(
  '/faqs/:id',
  requirePermission('support_tickets', 'update'),
  SupportManagementController.updateFaq
);
router.delete(
  '/faqs/:id',
  requirePermission('support_tickets', 'delete'),
  SupportManagementController.deleteFaq
);

/* ======================== TICKETS ======================== */
router.get(
  '/tickets',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getTickets
);
router.get(
  '/tickets/stats',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getTicketStats
);
router.get(
  '/tickets/:id',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getTicketById
);
router.put(
  '/tickets/:id/status',
  requirePermission('support_tickets', 'update'),
  SupportManagementController.updateTicketStatus
);
router.get(
  '/tickets/:id/messages',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getTicketMessages
);
router.post(
  '/tickets/:id/messages',
  requirePermission('support_tickets', 'create'),
  SupportManagementController.sendSupportMessage
);

/* ======================== USER TICKETS ======================== */

// User — create support ticket
router.post(
  '/tickets/user',
  requirePermission('support_tickets', 'create'),
  SupportManagementController.createUserTicket
);

// User — get my tickets
router.get(
  '/tickets/user/my-tickets/:userId',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getUserTickets
);

// Admin — get all user tickets
router.get(
  '/tickets/user/all',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getAllUserTickets
);

// Get single user ticket
router.get(
  '/tickets/user/:id',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getUserTicketById
);

// Admin — update user ticket status
router.patch(
  '/tickets/user/:id/status',
  requirePermission('support_tickets', 'update'),
  SupportManagementController.updateUserTicketStatus
);

// Get user ticket messages
router.get(
  '/tickets/user/:id/messages',
  requirePermission('support_tickets', 'read'),
  SupportManagementController.getUserTicketMessages
);

router.post(
  '/tickets/user/:id/messages',
  requirePermission('support_tickets', 'create'),
  SupportManagementController.sendUserSupportMessage
);

/* ======================== INBOX (driver + rider tickets) ======================== */
const inboxParams = Joi.object({
  side: Joi.string().valid('driver', 'user').required(),
  id: Joi.string().uuid().required(),
});
const manageBody = Joi.object({
  assigned_to: Joi.alternatives().try(Joi.string().valid('me'), Joi.string().uuid()).allow(null),
  priority: Joi.string().valid('low', 'medium', 'high'),
  category: Joi.string().trim().max(50),
  admin_notes: Joi.string().trim().max(2000).allow('', null),
  needs_info: Joi.boolean(),
}).min(1);

router.get('/inbox', requirePermission('support_tickets', 'read'), SupportInboxController.list);
router.get('/inbox/counts', requirePermission('support_tickets', 'read'), SupportInboxController.counts);
router.get('/inbox/agents', requirePermission('support_tickets', 'read'), SupportInboxController.agents);
router.get(
  '/inbox/:side/:id',
  requirePermission('support_tickets', 'read'),
  validateParams(inboxParams),
  SupportInboxController.get
);
router.patch(
  '/inbox/:side/:id',
  requirePermission('support_tickets', 'update'),
  validateParams(inboxParams),
  validateBody(manageBody),
  SupportInboxController.manage
);
router.post(
  '/inbox/:side/:id/read',
  requirePermission('support_tickets', 'read'),
  validateParams(inboxParams),
  SupportInboxController.markRead
);
router.post(
  '/inbox/:side/:id/resolve',
  requirePermission('support_tickets', 'update'),
  validateParams(inboxParams),
  validateBody(Joi.object({ admin_notes: Joi.string().trim().max(2000).allow('', null) })),
  SupportInboxController.resolve
);

export default router;
