import { Router } from 'express';
import { Joi } from 'celebrate';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';
import { validateBody, validateParams } from '../../utilities/helper';
import { CallManagementController, TelephonyWebhookController } from './callManagement.controller';

/** Support call desk (phone calls with drivers and riders). Uses the support_tickets permission. */
const router = Router();
router.use(isAuthenticated);

const OUTCOMES = ['resolved', 'follow_up', 'no_answer', 'busy', 'wrong_number', 'escalated'];
const PRIORITIES = ['low', 'medium', 'high'];

const idParams = Joi.object({ id: Joi.string().uuid().required() });
const personFields = {
  party_type: Joi.string().valid('driver', 'user', 'unknown').required(),
  driver_id: Joi.string().uuid().allow(null),
  user_id: Joi.string().uuid().allow(null),
  phone_number: Joi.string().trim().min(3).max(20).required(),
  caller_name: Joi.string().trim().max(120).allow('', null),
};

const logCallBody = Joi.object({
  ...personFields,
  direction: Joi.string().valid('inbound', 'outbound').required(),
  reason: Joi.string().trim().min(1).max(50).required(),
  outcome: Joi.string().valid(...OUTCOMES).required(),
  duration_seconds: Joi.number().integer().min(0).max(86400).allow(null),
  notes: Joi.string().trim().max(4000).allow('', null),
  trip_code: Joi.string().trim().max(50).allow('', null),
  ticket_id: Joi.string().uuid().allow(null),
  callback_id: Joi.string().uuid().allow(null),
  started_at: Joi.date().iso().max('now').allow(null),
  retry_at: Joi.date().iso().allow(null),
  schedule: Joi.object({
    due_at: Joi.date().iso().required(),
    assigned_to: Joi.string().uuid().allow(null),
    priority: Joi.string().valid(...PRIORITIES),
    notes: Joi.string().trim().max(2000).allow('', null),
  }).allow(null),
});

const scheduleBody = Joi.object({
  due_at: Joi.date().iso().required(),
  assigned_to: Joi.string().uuid().allow(null),
  priority: Joi.string().valid(...PRIORITIES),
  notes: Joi.string().trim().max(2000).allow('', null),
}).allow(null);

const dialBody = Joi.object({
  ...personFields,
  reason: Joi.string().trim().min(1).max(50),
  callback_id: Joi.string().uuid().allow(null),
});

const resultBody = Joi.object({
  reason: Joi.string().trim().min(1).max(50).required(),
  outcome: Joi.string().valid(...OUTCOMES).required(),
  notes: Joi.string().trim().max(4000).allow('', null),
  trip_code: Joi.string().trim().max(50).allow('', null),
  duration_seconds: Joi.number().integer().min(0).max(86400).allow(null),
  callback_id: Joi.string().uuid().allow(null),
  retry_at: Joi.date().iso().allow(null),
  schedule: scheduleBody,
});

const updateCallBody = Joi.object({
  outcome: Joi.string().valid(...OUTCOMES),
  reason: Joi.string().trim().min(1).max(50),
  notes: Joi.string().trim().max(4000).allow('', null),
  duration_seconds: Joi.number().integer().min(0).max(86400).allow(null),
  trip_code: Joi.string().trim().max(50).allow('', null),
}).min(1);

const createCallbackBody = Joi.object({
  ...personFields,
  reason: Joi.string().trim().min(1).max(50).required(),
  notes: Joi.string().trim().max(2000).allow('', null),
  priority: Joi.string().valid(...PRIORITIES),
  due_at: Joi.date().iso().required(),
  assigned_to: Joi.alternatives().try(Joi.string().valid('me'), Joi.string().uuid()).allow(null),
});

const updateCallbackBody = Joi.object({
  due_at: Joi.date().iso(),
  assigned_to: Joi.alternatives().try(Joi.string().valid('me'), Joi.string().uuid()).allow(null),
  priority: Joi.string().valid(...PRIORITIES),
  notes: Joi.string().trim().max(2000).allow('', null),
  status: Joi.string().valid('cancelled'),
  cancel_reason: Joi.string().trim().max(300).allow('', null),
}).min(1);

router.get('/summary', requirePermission('support_tickets', 'read'), CallManagementController.summary);
router.get('/lookup', requirePermission('support_tickets', 'read'), CallManagementController.lookup);
router.get(
  '/people/:party/:id',
  requirePermission('support_tickets', 'read'),
  validateParams(Joi.object({ party: Joi.string().valid('driver', 'user').required(), id: Joi.string().uuid().required() })),
  CallManagementController.personHistory
);

router.get('/provider', requirePermission('support_tickets', 'read'), CallManagementController.provider);
router.put(
  '/me/phone',
  requirePermission('support_tickets', 'create'),
  validateBody(Joi.object({ phone: Joi.string().trim().pattern(/^\+?[\d\s-]{10,16}$/).required() })),
  CallManagementController.setMyPhone
);
router.post('/dial', requirePermission('support_tickets', 'create'), validateBody(dialBody), CallManagementController.dial);

router.get('/calls', requirePermission('support_tickets', 'read'), CallManagementController.listCalls);
router.get('/calls/:id', requirePermission('support_tickets', 'read'), validateParams(idParams), CallManagementController.getCall);
router.get('/calls/:id/recording', requirePermission('support_tickets', 'read'), validateParams(idParams), CallManagementController.recording);
router.post(
  '/calls/:id/result',
  requirePermission('support_tickets', 'create'),
  validateParams(idParams),
  validateBody(resultBody),
  CallManagementController.completeCall
);
router.post('/calls', requirePermission('support_tickets', 'create'), validateBody(logCallBody), CallManagementController.logCall);
router.patch(
  '/calls/:id',
  requirePermission('support_tickets', 'update'),
  validateParams(idParams),
  validateBody(updateCallBody),
  CallManagementController.updateCall
);

router.get('/callbacks', requirePermission('support_tickets', 'read'), CallManagementController.listCallbacks);
router.post(
  '/callbacks',
  requirePermission('support_tickets', 'create'),
  validateBody(createCallbackBody),
  CallManagementController.createCallback
);
router.patch(
  '/callbacks/:id',
  requirePermission('support_tickets', 'update'),
  validateParams(idParams),
  validateBody(updateCallbackBody),
  CallManagementController.updateCallback
);

export default router;

/** Public: Exotel posts call events here (checked against EXOTEL_WEBHOOK_TOKEN). Mounted at /api/telephony. */
export const telephonyPublicRoutes = Router();
telephonyPublicRoutes.post('/exotel/status', TelephonyWebhookController.exotelStatus);
telephonyPublicRoutes.get('/exotel/inbound', TelephonyWebhookController.exotelInbound);
telephonyPublicRoutes.post('/exotel/inbound', TelephonyWebhookController.exotelInbound);
