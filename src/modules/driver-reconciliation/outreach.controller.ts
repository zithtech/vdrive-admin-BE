// src/modules/driver-reconciliation/outreach.controller.ts
import { Request, Response, NextFunction } from 'express';
import { OutreachError, OutreachRepository, SORTS, type LeadFilters } from './outreach.repository';
import { isOutreachStatus, type OutreachStatus } from './outreach.rules';

const adminIdOf = (req: Request): string => (req as Request & { user?: { id: string } }).user?.id as string;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const list = (v: unknown) =>
  (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [])
    .map((x) => String(x).trim())
    .filter(Boolean);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const STAGES = ['not_registered', 'in_progress', 'onboarded'] as const;
const FOLLOW_UPS = ['due', 'overdue', 'upcoming', 'none'] as const;

/** Reads the list filters from the query string; anything unknown is refused rather than ignored. */
export function parseLeadFilters(q: Record<string, unknown>): LeadFilters | { error: string } {
  const page = Math.max(1, parseInt(String(q.page ?? '1'), 10) || 1);
  const limit = Math.min(200, Math.max(1, parseInt(String(q.limit ?? '25'), 10) || 25));

  const statuses = list(q.status);
  if (statuses.some((s) => !isOutreachStatus(s))) return { error: 'Unknown outreach status' };
  const stage = str(q.stage);
  if (stage && !(STAGES as readonly string[]).includes(stage)) return { error: 'Unknown signup stage' };
  const owner = str(q.owner);
  if (owner && owner !== 'me' && owner !== 'unassigned' && !UUID.test(owner)) return { error: 'Unknown owner' };
  const followUp = str(q.followUp);
  if (followUp && !(FOLLOW_UPS as readonly string[]).includes(followUp)) return { error: 'Unknown follow-up filter' };
  const sort = str(q.sort);
  if (sort && !(sort in SORTS)) return { error: 'Unknown sort' };
  const joinedFrom = str(q.joinedFrom);
  const joinedTo = str(q.joinedTo);
  if ((joinedFrom && !DATE.test(joinedFrom)) || (joinedTo && !DATE.test(joinedTo))) return { error: 'Dates must be YYYY-MM-DD' };
  const uploadId = q.uploadId !== undefined ? parseInt(String(q.uploadId), 10) : undefined;
  if (uploadId !== undefined && !(uploadId > 0)) return { error: 'Invalid upload' };

  return {
    search: str(q.search)?.slice(0, 100),
    statuses: statuses as OutreachStatus[],
    stage: stage as LeadFilters['stage'],
    owner,
    followUp: followUp as LeadFilters['followUp'],
    states: list(q.state).slice(0, 50),
    joinedFrom,
    joinedTo,
    uploadId,
    sort: sort as LeadFilters['sort'],
    limit,
    offset: (page - 1) * limit,
  };
}

const leadId = (req: Request) => {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
};

/** OutreachError → its status; anything else goes to the app's error handler. */
const run =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof OutreachError) {
        return res.status(err.status).json({ success: false, message: err.message, ...(err.extra || {}) });
      }
      next(err);
    }
  };

const withLead = (fn: (id: number, req: Request, res: Response) => Promise<unknown>) =>
  run(async (req, res) => {
    const id = leadId(req);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid lead' });
    return fn(id, req, res);
  });

export const OutreachController = {
  list: run(async (req, res) => {
    const f = parseLeadFilters(req.query as Record<string, unknown>);
    if ('error' in f) return res.status(400).json({ success: false, message: f.error });
    const [result, summary] = await Promise.all([OutreachRepository.list(f, adminIdOf(req)), OutreachRepository.summary(adminIdOf(req))]);
    const page = f.offset / f.limit + 1;
    return res.status(200).json({
      success: true,
      data: { leads: result.leads, counts: result.counts, summary, pagination: { page, limit: f.limit, total: result.total } },
    });
  }),

  meta: run(async (_req, res) => {
    return res.status(200).json({ success: true, data: await OutreachRepository.meta() });
  }),

  detail: withLead(async (id, _req, res) => {
    const data = await OutreachRepository.detail(id);
    if (!data) return res.status(404).json({ success: false, message: 'Lead not found' });
    return res.status(200).json({ success: true, data });
  }),

  create: run(async (req, res) => {
    const lead = await OutreachRepository.create(req.body, adminIdOf(req));
    return res.status(201).json({ success: true, message: 'Lead added', data: lead });
  }),

  update: withLead(async (id, req, res) => {
    const lead = await OutreachRepository.update(id, req.body, adminIdOf(req));
    return res.status(200).json({ success: true, message: 'Lead updated', data: lead });
  }),

  changeStatus: withLead(async (id, req, res) => {
    const lead = await OutreachRepository.changeStatus(id, req.body, adminIdOf(req));
    return res.status(200).json({ success: true, message: 'Status updated', data: lead });
  }),

  logContact: withLead(async (id, req, res) => {
    const lead = await OutreachRepository.logContact(id, req.body, adminIdOf(req));
    return res.status(201).json({ success: true, message: 'Contact logged', data: lead });
  }),

  addNote: withLead(async (id, req, res) => {
    const lead = await OutreachRepository.addNote(id, req.body.body, adminIdOf(req));
    return res.status(201).json({ success: true, message: 'Note added', data: lead });
  }),

  assign: withLead(async (id, req, res) => {
    const to = req.body.adminId === 'me' ? adminIdOf(req) : (req.body.adminId ?? null);
    const lead = await OutreachRepository.assign(id, to, adminIdOf(req));
    return res.status(200).json({ success: true, message: to ? 'Owner set' : 'Owner removed', data: lead });
  }),

  refreshSignup: withLead(async (id, req, res) => {
    const r = await OutreachRepository.refreshSignup(id, adminIdOf(req));
    const message = !r.found
      ? 'No driver account with this phone number yet'
      : r.converted
        ? 'Driver finished signup: lead marked Onboarded'
        : r.linked
          ? 'Driver account found and linked'
          : r.stepChanged
            ? 'Signup progress updated'
            : 'Signup progress is up to date';
    return res.status(200).json({ success: true, message, data: r });
  }),

  remove: withLead(async (id, _req, res) => {
    await OutreachRepository.remove(id);
    return res.status(200).json({ success: true, message: 'Lead deleted' });
  }),

  bulk: run(async (req, res) => {
    const { ids, action } = req.body as { ids: number[]; action: string };
    const by = adminIdOf(req);
    const kind =
      action === 'status'
        ? { kind: 'status' as const, input: { status: req.body.status, followUpAt: req.body.followUpAt, reason: req.body.reason, note: req.body.note } }
        : action === 'assign'
          ? { kind: 'assign' as const, to: req.body.adminId === 'me' ? by : (req.body.adminId ?? null) }
          : { kind: 'whatsapp_sent' as const };
    const results = await OutreachRepository.bulk(Array.from(new Set(ids)), kind, by);
    return bulkResponse(res, results);
  }),

  bulkDelete: run(async (req, res) => {
    const results = await OutreachRepository.bulk(Array.from(new Set(req.body.ids as number[])), { kind: 'delete' }, adminIdOf(req));
    return bulkResponse(res, results);
  }),
};

function bulkResponse(res: Response, results: { id: string; ok: boolean; error?: string }[]) {
  const changed = results.filter((r) => r.ok).length;
  const failed = results.length - changed;
  return res.status(200).json({
    success: changed > 0,
    message: !changed && failed ? results[0].error || 'Nothing changed' : failed ? `${changed} updated, ${failed} skipped` : `${changed} updated`,
    data: { results, changed, failed },
  });
}
