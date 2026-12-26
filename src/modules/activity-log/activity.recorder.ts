// src/modules/activity-log/activity.recorder.ts
/**
 * Records every successful admin change in admin_audit_logs.
 *
 * Mounted once, after authentication: for POST/PUT/PATCH/DELETE it snapshots the record before
 * the handler runs (when the catalog knows which record), lets the request through untouched, and
 * after a 2xx/3xx answer writes one row per record changed, with the admin, action, before/after
 * and a redacted copy of the request. Failed requests are not recorded.
 *
 * The log must never break or slow an action: snapshot and write errors are logged and reported,
 * never thrown, and the write happens after the response has gone.
 */
import { NextFunction, Request, Response } from 'express';
import { logger } from '../../shared/logger';
import { reportError } from '../../shared/monitoring';
import { findRule, MODULE_LABELS, type CompiledRule, type RuleContext } from './activity.catalog';
import { ActivityRepository, actionLabel, type ActivityEntry } from './activity.repository';
import { loadSnapshots } from './activity.snapshots';
import { cleanIp, diff, guessEntityId, humanize, redactBody, stripLabels, type Snapshot } from './activity.util';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Audited by the booking API inside the money transaction. */
const SELF_AUDITED = /^\/finance(\/|$)/i;

type ActivityRequest = Request & { user?: { id: string; role: string }; activityModule?: string; requestId?: string };

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as object) } : {}) as Record<string, unknown>;

function summarize(action: string, label: string | null | undefined, detail?: string) {
  const text = [actionLabel(action), label].filter(Boolean).join(' ');
  return detail ? `${text} · ${detail}` : text;
}

/** For routes without a rule: TAXES_UPDATED, LOCATIONS_DELETED, ... */
function genericAction(method: string, module: string, hasId: boolean) {
  const verb = method === 'DELETE' ? 'DELETED' : method === 'POST' ? (hasId ? 'ACTION' : 'CREATED') : 'UPDATED';
  return `${module.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${verb}`;
}

/** Pulls `data.id` (or `id`) from a JSON response, for records created by the request. */
const createdId = (response: Record<string, unknown> | null) => {
  const data = response?.data as Record<string, unknown> | undefined;
  const id = data?.id ?? (data?.call as Record<string, unknown> | undefined)?.id ?? response?.id;
  return id === undefined || id === null ? undefined : String(id);
};

/** Writes rows, swallowing errors (with a log line and an error report). */
export async function recordActivity(entries: ActivityEntry[]) {
  if (!entries.length) return;
  try {
    await ActivityRepository.record(entries);
  } catch (err) {
    logger.error(`Activity log write failed (${entries[0].action}): ${(err as Error)?.message}`);
    reportError(err, { kind: 'activityLog', action: entries[0].action });
  }
}

/** Convenience for explicit records (sign-in, password changes): fills IP / user agent from the request. */
export function recordFromRequest(req: Request, entry: Omit<ActivityEntry, 'ip' | 'userAgent' | 'summary'> & { summary?: string; detail?: string }) {
  const { detail, ...rest } = entry;
  return recordActivity([
    {
      ...rest,
      summary: entry.summary || summarize(entry.action, entry.entityLabel, detail),
      ip: cleanIp(req.ip),
      userAgent: req.get('user-agent') || null,
      metadata: { method: req.method, path: req.originalUrl.split('?')[0], requestId: (req as ActivityRequest).requestId, ...(entry.metadata || {}) },
    },
  ]);
}

function idsFor(rule: CompiledRule | null, params: Record<string, string>, body: Record<string, unknown>, path: string): string[] {
  if (rule?.bulk) return rule.bulk.ids(body);
  if (rule?.id) {
    const id = rule.id({ params, body });
    return id ? [id] : [];
  }
  if (rule?.creates) return [];
  const id = guessEntityId(params, path);
  return id ? [id] : [];
}

export function activityRecorder(req: ActivityRequest, res: Response, next: NextFunction) {
  if (!MUTATING.has(req.method) || SELF_AUDITED.test(req.path)) return next();
  const match = findRule(req.method, req.path);
  if (match?.rule.skip) return next();

  const rule = match?.rule ?? null;
  const params = match?.params ?? {};
  // A copy: some handlers add fields to req.body (e.g. admin_id) before forwarding it.
  const body = asObject(req.body);
  const path = req.path;
  const originalPath = req.originalUrl.split('?')[0];

  let response: Record<string, unknown> | null = null;
  const json = res.json.bind(res);
  res.json = (payload: unknown) => {
    response = asObject(payload);
    return json(payload);
  };

  let before = new Map<string, Snapshot>();
  const requestedIds = idsFor(rule, params, body, path);

  res.on('finish', () => {
    void (async () => {
      try {
        if (res.statusCode >= 400 || !req.user?.id) return;
        // 200 with success:false means nothing changed (bulk routes report per record instead).
        if (response && response.success === false && !rule?.bulk) return;

        let entityIds = requestedIds;
        if (rule?.bulk?.ok) {
          const ok = rule.bulk.ok(response);
          if (ok) entityIds = requestedIds.filter((id) => ok.includes(id));
        }
        if (rule?.creates && !entityIds.length) {
          const id = createdId(response);
          if (id) entityIds = [id];
        }

        const after = rule?.snapshot ? await loadSnapshots(rule.snapshot, entityIds).catch(() => new Map<string, Snapshot>()) : new Map<string, Snapshot>();
        const module = rule?.module || req.activityModule || path.split('/').filter(Boolean)[0] || 'other';
        const entityType = rule?.entity || module;
        const targets = entityIds.length ? entityIds : [null];
        const metadata = {
          method: req.method,
          path: originalPath,
          route: rule?.path ?? null,
          status: res.statusCode,
          requestId: req.requestId ?? null,
          request: rule?.dropBody ? null : redactBody(body),
          ...(rule?.bulk ? { bulk: { requested: requestedIds.length, changed: entityIds.length } } : {}),
          ...(typeof response?.message === 'string' ? { result: (response.message as string).slice(0, 300) } : {}),
        };

        const entries: ActivityEntry[] = targets.map((id) => {
          const b = id ? before.get(id) ?? null : null;
          const a = id ? after.get(id) ?? null : null;
          const ctx: RuleContext = { params, body, response, before: b, after: a };
          const action = rule?.action
            ? typeof rule.action === 'function'
              ? rule.action(ctx)
              : rule.action
            : genericAction(req.method, module, Boolean(id));
          const changes = diff(b, a);
          const isCreate = Boolean(rule?.creates) || (!b && a);
          const label = (a?._label ?? b?._label ?? null) as string | null;
          const detail = rule?.detail?.(ctx);
          // The driver/rider a document, test, ... belongs to, so it shows in their history too.
          const owner = a?.driver_id ?? b?.driver_id ?? a?.user_id ?? b?.user_id;
          return {
            adminId: req.user!.id,
            action,
            module,
            entityType,
            entityId: id,
            entityLabel: label,
            summary: rule?.action ? summarize(action, label, detail) : `${humanize(action)} · ${MODULE_LABELS[module] || humanize(module)} · ${req.method} ${originalPath}`,
            before: isCreate ? null : changes ? changes.before : a ? null : stripLabels(b),
            after: isCreate ? stripLabels(a) : changes ? changes.after : null,
            reason: rule?.reason?.(body) ?? null,
            ip: cleanIp(req.ip),
            userAgent: req.get('user-agent') || null,
            metadata: owner && String(owner) !== id ? { ...metadata, subjectId: String(owner) } : metadata,
          };
        });
        await recordActivity(entries);
      } catch (err) {
        logger.error(`Activity log failed for ${req.method} ${originalPath}: ${(err as Error)?.message}`);
        reportError(err, { kind: 'activityLog', route: rule?.path ?? path });
      }
    })();
  });

  if (!rule?.snapshot || !requestedIds.length) return next();
  loadSnapshots(rule.snapshot, requestedIds)
    .then((m) => {
      before = m;
    })
    .catch((err) => logger.warn(`Activity snapshot failed for ${req.method} ${originalPath}: ${err?.message}`))
    .finally(() => next());
}
