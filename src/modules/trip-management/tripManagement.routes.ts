import { Router } from 'express';
import { TripManagementController } from './tripManagement.controller';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';
import { TripListController } from './tripList.controller';
import { TripActionsController } from './tripActions.controller';

const router = Router();

// Apply admin authentication to all routes
router.use(isAuthenticated);

// Trip management routes that proxy to user driver service
// Validation is handled by the user driver API
router.get('/', requirePermission('trips', 'read'), TripManagementController.getTrips);

// Admin Trips page: read straight from the database (paged, filtered, counted in SQL).
// Registered before '/:id' so these paths aren't taken for a trip id.
router.get('/list', requirePermission('trips', 'read'), TripListController.list);
router.get('/list/export', requirePermission('trips', 'read'), TripListController.export);
router.get('/details/:id', requirePermission('trips', 'read'), TripListController.detail);
router.get('/details/:id/route', requirePermission('trips', 'read'), TripListController.route);

// Admin actions with checks and reasons (the booking API makes the change).
router.post('/:id/actions/assign', requirePermission('trips', 'update'), TripActionsController.assign);
router.post('/:id/actions/notify', requirePermission('trips', 'update'), TripActionsController.notify);
router.post('/:id/actions/fare', requirePermission('trips', 'update'), TripActionsController.fare);
router.post('/:id/actions/cancel', requirePermission('trips', 'update'), TripActionsController.cancel);
router.post('/:id/actions/complete', requirePermission('trips', 'update'), TripActionsController.complete);

router.get('/:id', requirePermission('trips', 'read'), TripManagementController.getTripById);

router.post('/create', requirePermission('trips', 'create'), TripManagementController.createTrip);

router.patch(
  '/update/:id',
  requirePermission('trips', 'update'),
  TripManagementController.updateTrip
);

router.post(
  '/:id/assign',
  requirePermission('trips', 'update'),
  TripManagementController.assignDriver
);

router.post(
  '/:id/trigger',
  requirePermission('trips', 'update'),
  TripManagementController.triggerTrip
);

router.post(
  '/cancel/:id',
  requirePermission('trips', 'update'),
  TripManagementController.cancelTrip
);

export default router;
