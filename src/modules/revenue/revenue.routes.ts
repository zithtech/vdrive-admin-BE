// src/modules/revenue/revenue.routes.ts
import { Router } from 'express';
import { requirePermission } from '../../shared/authorization';
import { validateQuery } from '../../utilities/helper';
import { RevenueController as C } from './revenue.controller';
import { RevenueValidation as V } from './revenue.validator';

/**
 * Mounted at /api/revenue. T2Drive revenue = money paid in through Razorpay:
 * driver ride-wallet recharges + driver main-wallet top-ups + customer wallet top-ups.
 * Read-only. Dates are India time (from/to = YYYY-MM-DD, default last 30 days).
 *
 * Permissions (module "revenue"): read = see everything here; export = download lists / statement.
 */
const router = Router();
const can = (action: 'read' | 'export') => requirePermission('revenue', action);

router.get('/summary', can('read'), validateQuery(V.range), C.summary);
router.get('/timeseries', can('read'), validateQuery(V.timeseries), C.timeseries);
router.get('/payments', can('read'), validateQuery(V.payments), C.payments);
router.get('/credits', can('read'), validateQuery(V.credits), C.credits);
router.get('/top-payers', can('read'), validateQuery(V.topPayers), C.topPayers);
router.get('/statement', can('read'), validateQuery(V.statement), C.statement);
router.get('/checks', can('read'), C.checks);

router.get('/payments/export', can('export'), validateQuery(V.payments), C.exportPayments);
router.get('/credits/export', can('export'), validateQuery(V.credits), C.exportCredits);

export default router;
