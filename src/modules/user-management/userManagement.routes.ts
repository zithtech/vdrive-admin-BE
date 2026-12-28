import { Router } from 'express';
import { UserManagementController } from './userManagement.controller';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';

const router = Router();

// Apply admin authentication to all routes
router.use(isAuthenticated);

router.get('/', requirePermission('customers', 'read'), UserManagementController.getUsers);

// Fixed paths first: anything after /:id would be read as an id.
router.get('/riders', requirePermission('customers', 'read'), UserManagementController.getRiders);
router.get('/riders/stats', requirePermission('customers', 'read'), UserManagementController.getRiderStats);
router.get('/riders/export', requirePermission('customers', 'read'), UserManagementController.exportRiders);
router.get('/riders/:id', requirePermission('customers', 'read'), UserManagementController.getRider);
router.post('/riders/bulk/status', requirePermission('customers', 'update'), UserManagementController.bulkChangeRiderStatus);
router.patch('/riders/:id/status', requirePermission('customers', 'update'), UserManagementController.changeRiderStatus);
router.get('/riders/:id/overview', requirePermission('customers', 'read'), UserManagementController.getRiderOverview);
router.get('/riders/:id/trips', requirePermission('customers', 'read'), UserManagementController.getRiderTrips);
router.get('/riders/:id/wallet', requirePermission('customers', 'read'), UserManagementController.getRiderWallet);
router.get('/riders/:id/coupons', requirePermission('customers', 'read'), UserManagementController.getRiderCoupons);
router.get('/riders/:id/ratings', requirePermission('customers', 'read'), UserManagementController.getRiderRatings);
router.get('/riders/:id/sos', requirePermission('customers', 'read'), UserManagementController.getRiderSos);
router.get('/riders/:id/history', requirePermission('customers', 'read'), UserManagementController.getRiderHistory);
router.get('/riders/:id/notes', requirePermission('customers', 'read'), UserManagementController.getRiderNotes);
router.post('/riders/:id/notes', requirePermission('customers', 'update'), UserManagementController.addRiderNote);
router.delete('/riders/:id/notes/:noteId', requirePermission('customers', 'update'), UserManagementController.deleteRiderNote);
router.get('/search', requirePermission('customers', 'read'), UserManagementController.searchUsers);

router.get('/:id', requirePermission('customers', 'read'), UserManagementController.getUserById);

router.post('/', requirePermission('customers', 'create'), UserManagementController.createUser);

router.patch('/:id', requirePermission('customers', 'update'), UserManagementController.updateUser);

router.patch(
  '/block/:id',
  requirePermission('customers', 'update'),
  UserManagementController.blockUser
);

router.patch(
  '/unblock/:id',
  requirePermission('customers', 'update'),
  UserManagementController.unblockUser
);

router.patch(
  '/disable/:id',
  requirePermission('customers', 'update'),
  UserManagementController.disableUser
);

router.patch(
  '/enable/:id',
  requirePermission('customers', 'update'),
  UserManagementController.enableUser
);

router.patch(
  '/suspend/:id',
  requirePermission('customers', 'update'),
  UserManagementController.suspendUser
);

router.patch(
  '/unsuspend/:id',
  requirePermission('customers', 'update'),
  UserManagementController.unsuspendUser
);

router.delete(
  '/:id',
  requirePermission('customers', 'delete'),
  UserManagementController.deleteUser
);

export default router;
