// src/modules/activity-log/activity.controller.ts
import { NextFunction, Request, Response } from 'express';
import { successResponse } from '../../shared/errorHandler';
import { ActivityRepository, type ActivityFilters } from './activity.repository';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CODE = /^[A-Za-z0-9_.-]{1,64}$/;

const text = (v: unknown, max = 100) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const code = (v: unknown) => {
  const s = text(v, 64);
  return s && CODE.test(s) && s !== 'ALL' ? s : undefined;
};
const date = (v: unknown) => {
  const s = text(v, 10);
  return s && DATE.test(s) && !Number.isNaN(Date.parse(s)) ? s : undefined;
};
const int = (v: unknown, fallback: number, max: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
};

/** Reads filters from the query string; anything malformed is ignored rather than trusted. */
export function parseFilters(q: Record<string, unknown>): ActivityFilters {
  const adminId = text(q.adminId, 36);
  return {
    page: int(q.page, 1, 10000),
    limit: int(q.limit, 25, 100),
    search: text(q.search),
    module: code(q.module),
    action: code(q.action),
    adminId: adminId && UUID.test(adminId) ? adminId : undefined,
    entityType: code(q.entityType),
    entityId: text(q.entityId, 64),
    relatedTo: text(q.relatedTo, 64),
    from: date(q.from),
    to: date(q.to),
    sensitive: q.sensitive === 'true' || q.sensitive === '1',
  };
}

/** A CSV cell: quoted, and never read as a formula by Excel/Sheets. */
export const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

export const ActivityController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await ActivityRepository.list(parseFilters(req.query as Record<string, unknown>));
      return successResponse(res, 200, 'Activity log', data);
    } catch (err) {
      next(err);
    }
  },

  async meta(_req: Request, res: Response, next: NextFunction) {
    try {
      return successResponse(res, 200, 'Activity log filters', await ActivityRepository.meta());
    } catch (err) {
      next(err);
    }
  },

  async exportCsv(req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await ActivityRepository.exportRows(parseFilters(req.query as Record<string, unknown>));
      const header = ['Time (IST)', 'Admin', 'Admin email', 'Role', 'Area', 'Action', 'What happened', 'Record type', 'Record id', 'Reason', 'IP'];
      const lines = rows.map((r) =>
        [r.time_ist, r.admin_name, r.admin_email, r.admin_role, r.module, r.action, r.summary, r.entity_type, r.entity_id, r.reason, r.ip]
          .map(csvCell)
          .join(',')
      );
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="activity-log-${stamp}.csv"`);
      return res.status(200).send(`\uFEFF${[header.map(csvCell).join(','), ...lines].join('\r\n')}\r\n`);
    } catch (err) {
      next(err);
    }
  },
};
