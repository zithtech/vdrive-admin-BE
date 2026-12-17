// src/modules/ride-wallet/rideWallet.routes.ts
import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { validateBody, validateParams } from '../../utilities/helper';
import { RideWalletAdminController } from './rideWallet.controller';
import { RideWalletValidation } from './rideWallet.validator';

const router = Router();

router.get('/plans', requirePermission('recharge', 'read'), RideWalletAdminController.getPlans);
router.post(
  '/plans',
  requirePermission('recharge', 'create'),
  validateBody(RideWalletValidation.createPlan),
  RideWalletAdminController.createPlan
);
router.patch(
  '/plans/:id',
  requirePermission('recharge', 'update'),
  validateParams(RideWalletValidation.idParam),
  validateBody(RideWalletValidation.updatePlan),
  RideWalletAdminController.updatePlan
);
router.patch(
  '/plans/:id/status',
  requirePermission('recharge', 'update'),
  validateParams(RideWalletValidation.idParam),
  validateBody(RideWalletValidation.toggleStatus),
  RideWalletAdminController.togglePlanStatus
);

router.get('/config', requirePermission('recharge', 'read'), RideWalletAdminController.getConfig);
router.patch(
  '/config',
  requirePermission('recharge', 'update'),
  validateBody(RideWalletValidation.updateConfig),
  RideWalletAdminController.updateConfig
);

router.get('/payments', requirePermission('recharge', 'read'), RideWalletAdminController.getPayments);
router.get('/wallets', requirePermission('recharge', 'read'), RideWalletAdminController.getWalletsOverview);
router.get(
  '/transactions',
  requirePermission('recharge', 'read'),
  RideWalletAdminController.getGlobalTransactions
);
router.get(
  '/driver/:driverId',
  requirePermission('recharge', 'read'),
  validateParams(RideWalletValidation.driverIdParam),
  RideWalletAdminController.getDriverWallet
);
router.post(
  '/driver/:driverId/adjust',
  requirePermission('recharge', 'update'),
  validateParams(RideWalletValidation.driverIdParam),
  validateBody(RideWalletValidation.adjustWallet),
  RideWalletAdminController.adjustDriverWallet
);

export default router;
