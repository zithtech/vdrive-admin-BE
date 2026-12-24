import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { validateBody, validateParams, validateQuery } from '../../utilities/helper';
import RidePricingController from './ridePricing.controller';
import { RidePricingValidation as V } from './ridePricing.validator';

/** Mounted at /api/ride-pricing (admin JWT required). */
const router = Router();

router.get('/overview', requirePermission('pricing', 'read'), RidePricingController.overview);
router.get('/history', requirePermission('pricing', 'read'), validateQuery(V.history), RidePricingController.history);
router.post('/preview', requirePermission('pricing', 'read'), validateBody(V.preview), RidePricingController.preview);

router.get('/', requirePermission('pricing', 'read'), validateQuery(V.list), RidePricingController.list);
router.post('/', requirePermission('pricing', 'create'), validateBody(V.create), RidePricingController.create);
router.get('/:id', requirePermission('pricing', 'read'), validateParams(V.id), RidePricingController.getById);
router.patch(
  '/:id',
  requirePermission('pricing', 'update'),
  validateParams(V.id),
  validateBody(V.update),
  RidePricingController.update
);
router.delete('/:id', requirePermission('pricing', 'delete'), validateParams(V.id), RidePricingController.remove);

// Going live / rolling back changes what every new booking is charged.
router.post('/switch', requirePermission('pricing', 'manage'), validateBody(V.switchSystem), RidePricingController.switchSystem);
router.post('/:id/activate', requirePermission('pricing', 'manage'), validateParams(V.id), RidePricingController.activate);
router.post(
  '/:id/deactivate',
  requirePermission('pricing', 'manage'),
  validateParams(V.id),
  RidePricingController.deactivate
);

export default router;
