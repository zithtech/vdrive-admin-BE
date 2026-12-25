// src/modules/finance/finance.routes.ts
import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { validateBody, validateParams, validateQuery } from '../../utilities/helper';
import { FinanceController as C } from './finance.controller';
import { FinanceValidation as V } from './finance.validator';

/**
 * Mounted at /api/finance: cancellation penalties, refunds (always into a wallet),
 * cancellations, settings and the cancellation policy.
 *
 * Permissions (module "finance"):
 *   read       see everything here
 *   update     review queue: approve / reject a penalty, reject a refund (policy-driven, no free amounts)
 *   manage     waive / reverse a penalty, create / approve a refund (moves money at the admin's discretion)
 *   configure  enforcement mode, driver minimum balance, cancellation policy
 */
const router = Router();
const can = (action: 'read' | 'update' | 'manage' | 'configure') => requirePermission('finance', action);

router.get('/summary', can('read'), C.summary);
router.get('/penalties', can('read'), validateQuery(V.penalties), C.listPenalties);
router.get('/penalties/:id', can('read'), validateParams(V.idParam), C.getPenalty);
router.get('/refunds', can('read'), validateQuery(V.refunds), C.listRefunds);
router.get('/refunds/:id', can('read'), validateParams(V.idParam), C.getRefund);
router.get('/cancellations', can('read'), validateQuery(V.cancellations), C.listCancellations);
router.get('/audit', can('read'), validateQuery(V.audit), C.listAudit);
router.get('/party/:partyType/:partyId', can('read'), validateParams(V.partyParam), C.party);
router.get('/party/:partyType/:partyId/trips', can('read'), validateParams(V.partyParam), C.partyTrips);
router.get('/people', can('read'), validateQuery(V.people), C.searchPeople);
router.get('/config', can('read'), C.getConfig);
router.get('/policies', can('read'), C.listPolicies);
router.get('/reconciliation', can('read'), C.reconciliation);

router.post('/penalties/:id/approve', can('update'), validateParams(V.idParam), validateBody(V.note), C.approvePenalty);
router.post('/penalties/:id/reject', can('update'), validateParams(V.idParam), validateBody(V.reason), C.rejectPenalty);
router.post('/penalties/:id/waive', can('manage'), validateParams(V.idParam), validateBody(V.reason), C.waivePenalty);
router.post('/penalties/:id/reverse', can('manage'), validateParams(V.idParam), validateBody(V.reason), C.reversePenalty);

router.post('/refunds', can('manage'), validateBody(V.createRefund), C.createRefund);
router.post('/refunds/:id/approve', can('manage'), validateParams(V.idParam), validateBody(V.note), C.approveRefund);
router.post('/refunds/:id/reject', can('update'), validateParams(V.idParam), validateBody(V.reason), C.rejectRefund);

router.put('/config', can('configure'), validateBody(V.updateConfig), C.updateConfig);
router.post('/policies', can('configure'), validateBody(V.publishPolicy), C.publishPolicy);

export default router;
