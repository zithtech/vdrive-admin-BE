// src/modules/driver-reconciliation/driverReconciliation.routes.ts
import { Router } from 'express';
import { DriverReconciliationController } from './driverReconciliation.controller';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';
import { Joi } from 'celebrate';
import { validateBody } from '../../utilities/helper';
import { OutreachController } from './outreach.controller';
import { CONTACT_CHANNELS, OUTREACH_STATUSES } from './outreach.rules';

const router = Router();

// Apply authentication middleware to all routes
router.use(isAuthenticated);

// Driver Outreach is gated by the `drivers_outreach` module (matches the FE page).
// POST /api/driver-reconciliation/process - Process reconciliation data
router.post(
  '/process',
  requirePermission('drivers_outreach', 'create'),
  DriverReconciliationController.processReconciliationData
);

// POST /api/driver-reconciliation/sync - Sync data with live database
router.post(
  '/sync',
  requirePermission('drivers_outreach', 'update'),
  DriverReconciliationController.syncReconciliationData
);

// GET /api/driver-reconciliation/uploads - Get all uploads with pagination
router.get(
  '/uploads',
  requirePermission('drivers_outreach', 'read'),
  DriverReconciliationController.getUploads
);

// GET /api/driver-reconciliation/uploads/:uploadId - Get upload details
router.get(
  '/uploads/:uploadId',
  requirePermission('drivers_outreach', 'read'),
  DriverReconciliationController.getUploadDetails
);

// GET /api/driver-reconciliation/uploads/:uploadId/rows - Get reconciliation rows
router.get(
  '/uploads/:uploadId/rows',
  requirePermission('drivers_outreach', 'read'),
  DriverReconciliationController.getReconciliationRows
);

// GET /api/driver-reconciliation/rows - Get all reconciliation rows
router.get(
  '/rows',
  requirePermission('drivers_outreach', 'read'),
  DriverReconciliationController.getAllReconciliationRows
);

// POST /api/driver-reconciliation/whatsapp-campaign - Update WhatsApp campaign status
router.post(
  '/whatsapp-campaign',
  requirePermission('drivers_outreach', 'update'),
  DriverReconciliationController.updateWhatsAppCampaign
);

// GET /api/driver-reconciliation/summary - Get reconciliation summary statistics
router.get(
  '/summary',
  requirePermission('drivers_outreach', 'read'),
  DriverReconciliationController.getReconciliationSummary
);

// ── Leads: admins work each lead through the outreach pipeline ──────────────────────────────────
const text = (max: number) => Joi.string().trim().max(max).allow('', null);
const leadFields = {
  driver_name: text(255),
  phone: Joi.alternatives(Joi.string().trim().max(20), Joi.number()),
  mail: text(255),
  pincode: Joi.alternatives(Joi.string().trim().max(10).allow('', null), Joi.number()),
  dob: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow('', null),
  area: text(255),
  street: text(255),
  address: text(1000),
  district: text(255),
  state: text(255),
  country: text(255),
};
const followUpAt = Joi.date().iso().allow(null);
const statusFields = {
  status: Joi.string().valid(...OUTREACH_STATUSES).required(),
  followUpAt,
  reason: text(500),
  note: text(2000),
};
const ids = Joi.array().items(Joi.number().integer().positive()).min(1).max(500).required();
const adminRef = Joi.alternatives(Joi.string().valid('me'), Joi.string().uuid()).allow(null).required();

router.get('/leads', requirePermission('drivers_outreach', 'read'), OutreachController.list);
router.get('/leads/meta', requirePermission('drivers_outreach', 'read'), OutreachController.meta);
router.post(
  '/leads',
  requirePermission('drivers_outreach', 'create'),
  validateBody(Joi.object({ ...leadFields, phone: leadFields.phone.required(), assign_to_me: Joi.boolean() })),
  OutreachController.create
);
router.post(
  '/leads/bulk',
  requirePermission('drivers_outreach', 'update'),
  validateBody(
    Joi.object({
      ids,
      action: Joi.string().valid('status', 'assign', 'whatsapp_sent').required(),
      status: Joi.when('action', { is: 'status', then: statusFields.status, otherwise: Joi.forbidden() }),
      followUpAt: Joi.when('action', { is: 'status', then: followUpAt, otherwise: Joi.forbidden() }),
      reason: Joi.when('action', { is: 'status', then: statusFields.reason, otherwise: Joi.forbidden() }),
      note: Joi.when('action', { is: 'status', then: statusFields.note, otherwise: Joi.forbidden() }),
      adminId: Joi.when('action', { is: 'assign', then: adminRef, otherwise: Joi.forbidden() }),
    })
  ),
  OutreachController.bulk
);
router.post(
  '/leads/bulk-delete',
  requirePermission('drivers_outreach', 'delete'),
  validateBody(Joi.object({ ids })),
  OutreachController.bulkDelete
);
router.get('/leads/:id', requirePermission('drivers_outreach', 'read'), OutreachController.detail);
router.patch(
  '/leads/:id',
  requirePermission('drivers_outreach', 'update'),
  validateBody(Joi.object(leadFields).min(1)),
  OutreachController.update
);
router.delete('/leads/:id', requirePermission('drivers_outreach', 'delete'), OutreachController.remove);
router.post(
  '/leads/:id/status',
  requirePermission('drivers_outreach', 'update'),
  validateBody(Joi.object(statusFields)),
  OutreachController.changeStatus
);
router.post(
  '/leads/:id/contacts',
  requirePermission('drivers_outreach', 'update'),
  validateBody(
    Joi.object({
      channel: Joi.string().valid(...CONTACT_CHANNELS).required(),
      outcome: Joi.string().max(30).required(),
      note: text(2000),
      status: Joi.string().valid(...OUTREACH_STATUSES).allow(null),
      followUpAt,
      reason: text(500),
    })
  ),
  OutreachController.logContact
);
router.post(
  '/leads/:id/notes',
  requirePermission('drivers_outreach', 'update'),
  validateBody(Joi.object({ body: Joi.string().trim().min(1).max(2000).required() })),
  OutreachController.addNote
);
router.post(
  '/leads/:id/assign',
  requirePermission('drivers_outreach', 'update'),
  validateBody(Joi.object({ adminId: adminRef })),
  OutreachController.assign
);
router.post('/leads/:id/refresh', requirePermission('drivers_outreach', 'update'), OutreachController.refreshSignup);

export default router;
