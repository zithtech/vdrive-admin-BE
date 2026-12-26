import { Router } from 'express';
import { DriverManagementController } from './driverManagement.controller';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';

const router = Router();

// Apply admin authentication to all routes
router.use(isAuthenticated);

// Static/specific GET routes MUST come before the /:id wildcard
router.get('/', requirePermission('drivers', 'read'), DriverManagementController.getDrivers);
router.get('/fleet', requirePermission('drivers', 'read'), DriverManagementController.getFleetDrivers);
router.get('/fleet/stats', requirePermission('drivers', 'read'), DriverManagementController.getFleetStats);
router.get('/fleet/export', requirePermission('drivers', 'read'), DriverManagementController.exportFleetDrivers);
router.post('/bulk/status', requirePermission('drivers', 'update'), DriverManagementController.bulkChangeStatus);
router.get('/:id/history', requirePermission('drivers', 'read'), DriverManagementController.getDriverHistory);
router.get('/:id/notes', requirePermission('drivers', 'read'), DriverManagementController.getDriverNotes);
router.get('/:id/ratings', requirePermission('drivers', 'read'), DriverManagementController.getDriverRatings);
router.get('/:id/sos', requirePermission('drivers', 'read'), DriverManagementController.getDriverSos);
router.get('/:id/compliance', requirePermission('drivers', 'read'), DriverManagementController.getDriverCompliance);
router.patch(
  '/:id/documents/:documentId/expiry',
  requirePermission('drivers', 'update'),
  DriverManagementController.setDocumentExpiry
);
router.post('/:id/notes', requirePermission('drivers', 'update'), DriverManagementController.addDriverNote);
router.delete('/:id/notes/:noteId', requirePermission('drivers', 'update'), DriverManagementController.deleteDriverNote);
router.post('/:id/force-offline', requirePermission('drivers', 'update'), DriverManagementController.forceOffline);
// Dashboard overview is gated by `dashboard.read` (not drivers.read) so granting
// "view dashboard" unlocks the whole overview. It returns only aggregate summary data.
router.get(
  '/dashboard-stats',
  requirePermission('dashboard', 'read'),
  DriverManagementController.getDashboardStats
);
router.get(
  '/dashboard-stats/rides-overview',
  requirePermission('dashboard', 'read'),
  DriverManagementController.getRidesOverview
);
router.get(
  '/documents/history/:document_id',
  requirePermission('drivers', 'read'),
  DriverManagementController.getDocumentHistory
);
router.get(
  '/activity/:id',
  requirePermission('drivers', 'read'),
  DriverManagementController.getRideActivity
);
router.get(
  '/performance/:id',
  requirePermission('drivers', 'read'),
  DriverManagementController.getPerformance
);
router.get(
  '/earnings/:id/summary',
  requirePermission('drivers', 'read'),
  DriverManagementController.getEarningsSummary
);
router.get(
  '/wallet/:id/balance',
  requirePermission('drivers', 'read'),
  DriverManagementController.getWalletBalance
);
router.get(
  '/today-overview/:id',
  requirePermission('drivers', 'read'),
  DriverManagementController.getTodayOverview
);

// Wildcard /:id MUST come after all specific GET routes
router.get('/:id', requirePermission('drivers', 'read'), DriverManagementController.getDriverById);

router.post('/', requirePermission('drivers', 'create'), DriverManagementController.createDriver);
router.post(
  '/search',
  requirePermission('drivers', 'read'),
  DriverManagementController.searchNearbyDrivers
);
router.post(
  '/available-for-assignment',
  requirePermission('drivers', 'read'),
  DriverManagementController.getAvailableDriversForAssignment
);
router.post(
  '/admin-verify/:id',
  requirePermission('drivers', 'update'),
  DriverManagementController.adminVerifyDriver
);
router.post(
  '/:id/go-online',
  requirePermission('drivers', 'update'),
  DriverManagementController.goOnline
);
router.post(
  '/:id/go-offline',
  requirePermission('drivers', 'update'),
  DriverManagementController.goOffline
);

router.patch(
  '/documents/verify/:document_id',
  requirePermission('drivers', 'update'),
  DriverManagementController.verifyDocument
);
router.patch(
  '/documents/bulk-verify/:id',
  requirePermission('drivers', 'update'),
  DriverManagementController.bulkVerifyDocuments
);
router.post(
  '/documents/:document_id/ocr',
  requirePermission('drivers', 'update'),
  DriverManagementController.runOCR
);
router.patch(
  '/:id',
  requirePermission('drivers', 'update'),
  DriverManagementController.updateDriver
);

export const driverPublicRoutes = Router();
driverPublicRoutes.post('/onboarding', DriverManagementController.createDriverPublic);

export default router;
