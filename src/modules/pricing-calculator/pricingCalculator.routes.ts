import { Router, Request, Response, NextFunction } from 'express';
import config from '../../config';
import { logger } from '../../shared/logger';
import { PricingCalculatorController } from './pricingCalculator.controller';

const router = Router();

/**
 * Service-to-service guard. The booking API sends `x-internal-service-key`; other internal
 * callers use `x-api-key`. Until PRICING_ENFORCE_SERVICE_KEY=true it only logs bad calls, so the
 * key can be checked in the logs before it is enforced (a mismatch would otherwise stop every quote).
 */
const requireServiceKey = (req: Request, res: Response, next: NextFunction) => {
  const sent = (req.headers['x-internal-service-key'] || req.headers['x-api-key']) as string | undefined;
  const ok = !!config.internalServiceApiKey && sent === config.internalServiceApiKey;
  if (ok) return next();
  if (config.pricingEnforceServiceKey) {
    return res.status(401).json({ success: false, message: 'Unauthorized: invalid service key', code: 'INVALID_SERVICE_KEY' });
  }
  logger.warn(`⚠️ /api/pricing${req.path} called without a valid service key (not enforced yet) from ${req.ip}`);
  next();
};

// Called by the user-driver backend
router.post('/calculate-all-types', requireServiceKey, PricingCalculatorController.calculateAllTypes);
router.post('/estimate', requireServiceKey, PricingCalculatorController.estimate);
router.post('/route', requireServiceKey, PricingCalculatorController.route);

export default router;
