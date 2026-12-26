// src/modules/activity-log/activity.routes.ts
import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { ActivityController } from './activity.controller';

const router = Router();

router.get('/', requirePermission('audit', 'read'), ActivityController.list);
router.get('/meta', requirePermission('audit', 'read'), ActivityController.meta);
// Export is a bulk copy of the log: `audit.manage` ("retention, export") in the permission catalogue.
router.get('/export', requirePermission('audit', 'manage'), ActivityController.exportCsv);

export default router;
