// src/modules/main-wallet/mainWallet.routes.ts
import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { validateBody, validateParams, validateQuery } from '../../utilities/helper';
import { MainWalletController } from './mainWallet.controller';
import { MainWalletValidation as V } from './mainWallet.validator';

/** Mounted at /api/main-wallet: the drivers' main (cash) wallet. */
const router = Router();

router.get('/wallets', requirePermission('recharge', 'read'), validateQuery(V.wallets), MainWalletController.getWallets);
router.get(
  '/transactions',
  requirePermission('recharge', 'read'),
  validateQuery(V.transactions),
  MainWalletController.getTransactions
);
router.get(
  '/adjustments',
  requirePermission('recharge', 'read'),
  validateQuery(V.adjustments),
  MainWalletController.getAdjustments
);
router.get('/limits', requirePermission('recharge', 'read'), MainWalletController.getLimits);
router.get(
  '/driver/:driverId',
  requirePermission('recharge', 'read'),
  validateParams(V.driverIdParam),
  MainWalletController.getDriverWallet
);

// Moves real money: needs the dedicated wallet permission (recharge.manage), not just update.
router.post(
  '/driver/:driverId/adjust',
  requirePermission('recharge', 'manage'),
  validateParams(V.driverIdParam),
  validateBody(V.adjust),
  MainWalletController.adjust
);

export default router;
