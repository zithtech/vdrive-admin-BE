import { Router, Request, Response, NextFunction } from 'express';
import isAuthenticated from '../../shared/authentication';
import { requirePermission } from '../../shared/authorization';
import { LiveTrackingService } from './liveTracking.service';

const router = Router();

router.use(isAuthenticated);

/** Initial state for the live map: online drivers, latest GPS, ride status, summary counts. */
router.get('/drivers', requirePermission('drivers', 'read'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await LiveTrackingService.getSnapshot();
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

/** A single online driver, used when a driver comes online after the snapshot. 404 if not online. */
router.get('/drivers/:id', requirePermission('drivers', 'read'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const driver = await LiveTrackingService.getDriver(String(req.params.id));
    if (!driver) return res.status(404).json({ success: false, message: 'Driver is not online' });
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: driver });
  } catch (error) {
    next(error);
  }
});

export default router;
