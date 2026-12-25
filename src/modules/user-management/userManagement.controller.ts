import { Request, Response, NextFunction } from 'express';
import { forwardRequest } from '../../shared/forwardRequest';
import config from '../../config';
import { csvDocument, dateParam, listParam, numberParam } from '../../shared/listQuery';
import {
  RIDER_ACTIVITIES,
  RIDER_EXPORT_MAX_ROWS,
  RIDER_STATUSES,
  RIDER_VIEWS,
  RiderListRepository,
  type RiderActivity,
  type RiderExportRow,
  type RiderQuery,
} from './riderList.repository';
import { RIDER_ISSUE_CODES, riderIssueText } from './riderAttention';
import {
  RIDER_BULK_MAX,
  RIDER_MANAGED_STATUSES,
  RiderAdminError,
  RiderAdminService,
  type Actor,
  type RiderManagedStatus,
} from './riderAdmin.service';
import { NOTE_MAX_LENGTH, RiderAdminRepository, UUID_RE } from './riderAdmin.repository';
import {
  RIDER_TRIP_GROUPS,
  RIDER_TRIPS_MAX_LIMIT,
  RIDER_WALLET_MAX_LIMIT,
  RiderInsightsRepository,
  type RiderTripGroup,
} from './riderInsights.repository';

const RIDER_MAX_PAGE_SIZE = 100;
const REASON_MAX = 500;
/** Statuses that need a reason the rider (and the next admin) can read. */
const REASON_REQUIRED = new Set(['inactive', 'suspended', 'blocked']);

/** page and limit from the query string, clamped. */
export function pageParams(req: Request, defaultLimit: number, maxLimit: number) {
  const page = Math.max(1, Math.floor(numberParam(req.query.page) ?? 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(numberParam(req.query.limit) ?? defaultLimit)));
  return { page, limit };
}

/** A profile lookup keyed on the rider's UUID: 404 for anything else, so no query runs on junk. */
async function riderInsight(
  req: Request,
  res: Response,
  next: NextFunction,
  // eslint-disable-next-line no-unused-vars
  load: (id: string) => Promise<unknown>
) {
  try {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) return res.status(404).json({ success: false, message: 'Rider not found' });
    return res.status(200).json({ success: true, data: await load(id) });
  } catch (error) {
    next(error);
  }
}

const actorOf = (req: Request): Actor => {
  const user = (req as Request & { user?: { id?: string; role?: string } }).user;
  return { id: user?.id ?? null, role: user?.role ?? null };
};

/** Validates a status change body; returns an error message, or null when it's fine. */
export function riderStatusError(status: unknown, reason: unknown): string | null {
  if (!(RIDER_MANAGED_STATUSES as readonly string[]).includes(String(status))) {
    return `Status must be one of: ${RIDER_MANAGED_STATUSES.join(', ')}`;
  }
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (REASON_REQUIRED.has(String(status)) && text.length < 3) return 'Please give a reason (at least 3 characters).';
  if (text.length > REASON_MAX) return `Reason must be ${REASON_MAX} characters or fewer.`;
  return null;
}

const reasonOf = (raw: unknown) => (typeof raw === 'string' && raw.trim() ? raw.trim() : null);

const sendAdminError = (res: Response, err: RiderAdminError) =>
  res.status(err.statusCode).json({ success: false, code: err.code, message: err.message });

/** Turns the rider list query string into a safe RiderQuery; unknown values are dropped. */
export function parseRiderQuery(q: Record<string, unknown>): RiderQuery {
  const page = Math.max(1, Math.floor(numberParam(q.page) ?? 1));
  const limit = Math.min(RIDER_MAX_PAGE_SIZE, Math.max(1, Math.floor(numberParam(q.limit) ?? 15)));
  const view = (RIDER_VIEWS as readonly string[]).includes(String(q.view)) ? (q.view as RiderQuery['view']) : 'all';
  const search = typeof q.search === 'string' ? q.search.trim().slice(0, 100) : '';
  const activity = (RIDER_ACTIVITIES as readonly string[]).includes(String(q.activity))
    ? (q.activity as RiderActivity)
    : undefined;
  const clampRating = (n?: number) => (n === undefined ? undefined : Math.min(5, Math.max(0, n)));
  const ratingMin = clampRating(numberParam(q.rating_min));
  const ratingMax = clampRating(numberParam(q.rating_max));

  return {
    page,
    limit,
    view,
    search: search || undefined,
    statuses: listParam(q.status).filter((s) => (RIDER_STATUSES as readonly string[]).includes(s)),
    activity,
    // A full 0–5 range is no filter at all.
    ratingMin: ratingMin && ratingMin > 0 ? ratingMin : undefined,
    ratingMax: ratingMax !== undefined && ratingMax < 5 ? ratingMax : undefined,
    joinedFrom: dateParam(q.joined_from),
    joinedTo: dateParam(q.joined_to),
    sort: typeof q.sort === 'string' ? q.sort : 'joined',
    order: q.order === 'asc' ? 'asc' : 'desc',
    issues: listParam(q.issue).filter((c) => (RIDER_ISSUE_CODES as readonly string[]).includes(c)),
  };
}

const pct = (n: number | null) => (n === null || n === undefined ? '' : `${Math.round(n * 100)}%`);

/** CSV columns for the rider export, in order. */
// The base no-unused-vars rule misreads parameter names in function types.
// eslint-disable-next-line no-unused-vars
const RIDER_EXPORT_COLUMNS: [string, (r: RiderExportRow) => unknown][] = [
  ['Rider ID', (r) => r.user_code],
  ['Name', (r) => r.name],
  ['Phone', (r) => r.phone_number],
  ['Email', (r) => r.email],
  ['Status', (r) => r.status],
  ['Status note', (r) => r.status_note],
  ['On a trip now', (r) => (r.on_trip ? 'Yes' : 'No')],
  ['Completed trips', (r) => r.completed_trips],
  ['Bookings', (r) => r.booked_trips],
  ['Cancelled by rider', (r) => r.rider_cancellations],
  ['Cancel rate', (r) => pct(r.cancel_rate)],
  ['Rating from drivers', (r) => r.rating],
  ['Total spent (INR)', (r) => r.total_spent],
  ['Wallet (INR)', (r) => r.wallet_balance],
  ['Last ride', (r) => r.last_ride_at],
  ['Joined', (r) => r.joined_at],
  ['Needs attention', (r) => (r.issues || []).map(riderIssueText).join('; ')],
];

export const UserManagementController = {
  /** GET /users/riders: server-paged, filtered list for the Riders page. */
  async getRiders(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseRiderQuery(req.query as Record<string, unknown>);
      const result = await RiderListRepository.findPage(q);
      return res.status(200).json({
        success: true,
        data: {
          riders: result.riders,
          counts: result.counts,
          issueCounts: result.issueCounts,
          pagination: { page: q.page, limit: q.limit, total: result.total },
        },
      });
    } catch (error) {
      next(error);
    }
  },

  /** GET /users/riders/stats: whole-base totals for the stat cards. */
  async getRiderStats(_req: Request, res: Response, next: NextFunction) {
    try {
      return res.status(200).json({ success: true, data: await RiderListRepository.getStats() });
    } catch (error) {
      next(error);
    }
  },

  /** GET /users/riders/:id: one rider with the list's columns (any status but deleted). */
  async getRider(req: Request, res: Response, next: NextFunction) {
    try {
      const rider = await RiderListRepository.findOne(String(req.params.id));
      if (!rider) return res.status(404).json({ success: false, message: 'Rider not found' });
      return res.status(200).json({ success: true, data: rider });
    } catch (error) {
      next(error);
    }
  },

  /** PATCH /users/riders/:id/status: { status, reason }. */
  async changeRiderStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { status, reason } = req.body || {};
      const invalid = riderStatusError(status, reason);
      if (invalid) return res.status(400).json({ success: false, message: invalid });
      const result = await RiderAdminService.changeStatus(
        String(req.params.id),
        status as RiderManagedStatus,
        reasonOf(reason),
        actorOf(req)
      );
      const rider = await RiderListRepository.findOne(result.userId);
      return res.status(200).json({ success: true, data: { rider, changed: result.changed, onTrip: result.onTrip } });
    } catch (error) {
      if (error instanceof RiderAdminError) return sendAdminError(res, error);
      next(error);
    }
  },

  /** POST /users/riders/bulk/status: { riderIds, status, reason }. */
  async bulkChangeRiderStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { riderIds, status, reason } = req.body || {};
      if (!Array.isArray(riderIds) || riderIds.length === 0) {
        return res.status(400).json({ success: false, message: 'Pick at least one rider.' });
      }
      const ids = Array.from(
        new Set(riderIds.filter((v: unknown) => typeof v === 'string' && v.trim()).map((v: string) => v.trim()))
      ) as string[];
      if (ids.length === 0) return res.status(400).json({ success: false, message: 'Pick at least one rider.' });
      if (ids.length > RIDER_BULK_MAX) {
        return res.status(400).json({ success: false, message: `You can change up to ${RIDER_BULK_MAX} riders at once.` });
      }
      const invalid = riderStatusError(status, reason);
      if (invalid) return res.status(400).json({ success: false, message: invalid });

      const results = await RiderAdminService.bulkChangeStatus(ids, status as RiderManagedStatus, reasonOf(reason), actorOf(req));
      const failed = results.filter((r) => !r.ok).length;
      return res.status(200).json({
        success: failed === 0,
        message: failed ? `${results.length - failed} updated, ${failed} failed` : `${results.length} updated`,
        data: { results },
      });
    } catch (error) {
      next(error);
    }
  },

  /** GET /users/riders/:id/overview: open tickets and SOS, money owed, deletion request, last seen. */
  async getRiderOverview(req: Request, res: Response, next: NextFunction) {
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getOverview(id));
  },

  /** GET /users/riders/:id/trips?group=all|active|completed|cancelled&page&limit */
  async getRiderTrips(req: Request, res: Response, next: NextFunction) {
    const raw = typeof req.query.group === 'string' ? req.query.group : '';
    const group: RiderTripGroup = (RIDER_TRIP_GROUPS as readonly string[]).includes(raw) ? (raw as RiderTripGroup) : 'all';
    const { page, limit } = pageParams(req, 20, RIDER_TRIPS_MAX_LIMIT);
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getTrips(id, group, page, limit));
  },

  /** GET /users/riders/:id/wallet?page&limit: balance, totals, transactions, refunds, penalties. */
  async getRiderWallet(req: Request, res: Response, next: NextFunction) {
    const { page, limit } = pageParams(req, 20, RIDER_WALLET_MAX_LIMIT);
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getWallet(id, page, limit));
  },

  /** GET /users/riders/:id/coupons: coupons used, referral code, referrals both ways, rewards. */
  async getRiderCoupons(req: Request, res: Response, next: NextFunction) {
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getCoupons(id));
  },

  /** GET /users/riders/:id/ratings: drivers' ratings of the rider, ratings they gave, support tickets. */
  async getRiderRatings(req: Request, res: Response, next: NextFunction) {
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getRatings(id));
  },

  /** GET /users/riders/:id/sos: alerts the rider raised, and ones raised on their trips. */
  async getRiderSos(req: Request, res: Response, next: NextFunction) {
    return riderInsight(req, res, next, (id) => RiderInsightsRepository.getSos(id));
  },

  /** GET /users/riders/:id/history: status changes and deletion, newest first. */
  async getRiderHistory(req: Request, res: Response, next: NextFunction) {
    try {
      const id = String(req.params.id);
      if (!UUID_RE.test(id)) return res.status(404).json({ success: false, message: 'Rider not found' });
      return res.status(200).json({ success: true, data: await RiderAdminRepository.listHistory(id) });
    } catch (error) {
      next(error);
    }
  },

  /** GET /users/riders/:id/notes */
  async getRiderNotes(req: Request, res: Response, next: NextFunction) {
    try {
      const id = String(req.params.id);
      if (!UUID_RE.test(id)) return res.status(404).json({ success: false, message: 'Rider not found' });
      return res.status(200).json({ success: true, data: await RiderAdminRepository.listNotes(id) });
    } catch (error) {
      next(error);
    }
  },

  /** POST /users/riders/:id/notes: { body } */
  async addRiderNote(req: Request, res: Response, next: NextFunction) {
    try {
      const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
      if (!body) return res.status(400).json({ success: false, message: 'Write a note first.' });
      if (body.length > NOTE_MAX_LENGTH) {
        return res.status(400).json({ success: false, message: `Notes can be up to ${NOTE_MAX_LENGTH} characters.` });
      }
      const id = String(req.params.id);
      if (!(await RiderAdminRepository.currentStatus(id))) {
        return res.status(404).json({ success: false, message: 'Rider not found' });
      }
      const note = await RiderAdminRepository.addNote(id, body, actorOf(req).id);
      return res.status(201).json({ success: true, data: note });
    } catch (error) {
      next(error);
    }
  },

  /** DELETE /users/riders/:id/notes/:noteId. The note's author or a super admin only. */
  async deleteRiderNote(req: Request, res: Response, next: NextFunction) {
    try {
      const actor = actorOf(req);
      const id = String(req.params.id);
      const note = UUID_RE.test(id) ? await RiderAdminRepository.findNote(id, String(req.params.noteId)) : null;
      if (!note) return res.status(404).json({ success: false, message: 'Note not found' });
      if (actor.role !== 'super_admin' && note.author_id !== actor.id) {
        return res.status(403).json({ success: false, message: 'Only the person who wrote a note can delete it.' });
      }
      await RiderAdminRepository.deleteNote(note.id, actor.id);
      return res.status(200).json({ success: true });
    } catch (error) {
      next(error);
    }
  },

  /** GET /users/riders/export: the filtered riders as a CSV file (same filters as the list). */
  async exportRiders(req: Request, res: Response, next: NextFunction) {
    try {
      const q = parseRiderQuery(req.query as Record<string, unknown>);
      const { rows, truncated } = await RiderListRepository.findForExport(q);
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="riders-${stamp}.csv"`);
      res.setHeader('X-Export-Rows', String(rows.length));
      res.setHeader('X-Export-Truncated', truncated ? String(RIDER_EXPORT_MAX_ROWS) : 'false');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows, X-Export-Truncated');
      return res.status(200).send(csvDocument(RIDER_EXPORT_COLUMNS, rows));
    } catch (error) {
      next(error);
    }
  },

  async getUsers(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async getUserById(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async createUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async updateUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async blockUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async unblockUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
  async suspendUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async unsuspendUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async disableUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  /** DELETE /users/:id: { reason? }. Marks the account deleted and records who did it. */
  async deleteUser(req: Request, res: Response, next: NextFunction) {
    try {
      const reason = reasonOf(req.body?.reason);
      if (reason && reason.length > REASON_MAX) {
        return res.status(400).json({ success: false, message: `Reason must be ${REASON_MAX} characters or fewer.` });
      }
      await RiderAdminService.deleteRider(String(req.params.id), reason, actorOf(req));
      return res.status(200).json({ success: true, message: 'Rider deleted' });
    } catch (error) {
      if (error instanceof RiderAdminError) return sendAdminError(res, error);
      next(error);
    }
  },

  async enableUser(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },

  async searchUsers(req: Request, res: Response, next: NextFunction) {
    return forwardRequest(req, res, next, config.userDriverApiUrl);
  },
};
