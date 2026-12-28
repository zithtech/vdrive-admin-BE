// src/modules/activity-log/activity.repository.ts
/**
 * admin_audit_logs: one append-only log for every admin action. Finance rows are written by the
 * booking API (module NULL, shown as "finance"); everything else by the admin backend's recorder.
 */
import { query } from '../../shared/database';
import { ACTION_LABELS, COMPILED_RULES, MODULE_LABELS } from './activity.catalog';
import { humanize } from './activity.util';

export interface ActivityEntry {
  adminId: string;
  action: string;
  module: string;
  entityType: string;
  entityId?: string | null;
  entityLabel?: string | null;
  summary: string;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface ActivityFilters {
  page: number;
  limit: number;
  search?: string;
  module?: string;
  action?: string;
  adminId?: string;
  entityType?: string;
  entityId?: string;
  /** The record itself or anything that belongs to it (a driver's documents, tests, ...). */
  relatedTo?: string;
  from?: string; // YYYY-MM-DD, India time
  to?: string; // YYYY-MM-DD inclusive, India time
  sensitive?: boolean;
}

/** Money, access and account-standing actions: highlighted in the log and counted on its header. */
export const SENSITIVE_ACTIONS = [
  'DRIVER_BLOCKED', 'DRIVER_SUSPENDED', 'DRIVER_REINSTATED', 'RIDER_BLOCKED', 'RIDER_SUSPENDED', 'RIDER_REINSTATED',
  'RIDER_DELETED', 'ROLE_CREATED', 'ROLE_PERMISSIONS_CHANGED', 'ROLE_TYPE_CHANGED', 'ROLE_DELETED', 'ADMIN_CREATED',
  'ADMIN_ROLE_CHANGED', 'ADMIN_PASSWORD_SET', 'ADMIN_DELETED', 'RIDE_WALLET_ADJUSTED', 'MAIN_WALLET_ADJUSTED',
  'RIDE_PRICING_ACTIVATED', 'PRICING_SYSTEM_SWITCHED', 'PRICE_MATRIX_CLEARED', 'PENALTY_WAIVED', 'PENALTY_REVERSED',
  'REFUND_CREATED', 'REFUND_APPROVED', 'POLICY_PUBLISHED', 'CONFIG_UPDATED',
];

const FINANCE_ENTITIES = `('penalty', 'refund', 'policy', 'config', 'wallet')`;
/** Finance rows predate the module column: treat NULL as finance. */
const MODULE_SQL = `COALESCE(l.module, CASE WHEN l.entity_type IN ${FINANCE_ENTITIES} THEN 'finance' ELSE 'other' END)`;
const IST = `'Asia/Kolkata'`;

const ACTION_MODULE: Record<string, string> = {};
for (const r of COMPILED_RULES) {
  if (typeof r.action === 'string' && r.module && !ACTION_MODULE[r.action]) ACTION_MODULE[r.action] = r.module;
}

export const actionLabel = (action: string) => ACTION_LABELS[action] || humanize(action);

function whereFor(f: Omit<ActivityFilters, 'page' | 'limit'>) {
  const where: string[] = [];
  const params: unknown[] = [];
  const add = (sql: (n: string) => string, value: unknown) => {
    params.push(value);
    where.push(sql(`$${params.length}`));
  };
  if (f.module) add((p) => `${MODULE_SQL} = ${p}`, f.module);
  if (f.action) add((p) => `l.action = ${p}`, f.action);
  if (f.adminId) add((p) => `l.admin_id = ${p}::uuid`, f.adminId);
  if (f.entityType) add((p) => `l.entity_type = ${p}`, f.entityType);
  if (f.entityId) add((p) => `l.entity_id = ${p}`, f.entityId);
  if (f.relatedTo) add((p) => `(l.entity_id = ${p} OR l.metadata->>'subjectId' = ${p})`, f.relatedTo);
  if (f.from) add((p) => `l.created_at >= (${p}::date)::timestamp AT TIME ZONE ${IST}`, f.from);
  if (f.to) add((p) => `l.created_at < ((${p}::date + 1)::timestamp AT TIME ZONE ${IST})`, f.to);
  if (f.sensitive) add((p) => `l.action = ANY(${p}::text[])`, SENSITIVE_ACTIONS);
  if (f.search) {
    add(
      (p) => `(l.summary ILIKE ${p} OR l.entity_label ILIKE ${p} OR l.entity_id ILIKE ${p} OR l.action ILIKE ${p}
               OR l.reason ILIKE ${p} OR l.admin_name ILIKE ${p} OR a.name ILIKE ${p} OR a.email ILIKE ${p})`,
      `%${f.search.replace(/[\\%_]/g, '\\$&')}%`
    );
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

const FROM = `FROM admin_audit_logs l
  LEFT JOIN admin_users a ON a.id = l.admin_id
  LEFT JOIN roles r ON r.id = a.role_id`;

const SELECT = `SELECT l.id, l.created_at, l.action, ${MODULE_SQL} AS module, l.entity_type, l.entity_id, l.entity_label,
       l.summary, l.reason, l.before_state, l.after_state, l.metadata, host(l.ip_address) AS ip, l.user_agent,
       l.admin_id, COALESCE(a.name, l.admin_name) AS admin_name, a.email AS admin_email,
       COALESCE(r.name, a.role) AS admin_role`;

type Row = Record<string, unknown> & { action: string; summary: string | null; entity_label: string | null };

/** Finance rows have no summary: build one from the action and record. */
const withSummary = <T extends Row>(row: T) => ({
  ...row,
  action_label: actionLabel(row.action),
  sensitive: SENSITIVE_ACTIONS.includes(row.action),
  summary:
    row.summary ||
    [actionLabel(row.action), row.entity_label || (row.entity_id ? `${row.entity_type} ${String(row.entity_id).slice(0, 8)}` : '')]
      .filter(Boolean)
      .join(' '),
});

export const ActivityRepository = {
  async record(entries: ActivityEntry[]): Promise<void> {
    for (const e of entries) {
      await query(
        `INSERT INTO admin_audit_logs
           (admin_id, admin_name, action, module, entity_type, entity_id, entity_label, summary,
            before_state, after_state, reason, ip_address, user_agent, metadata)
         VALUES ($1::uuid, (SELECT name FROM admin_users WHERE id = $1::uuid), $2, $3, $4, $5, $6, $7,
                 $8, $9, $10, $11, $12, $13)`,
        [
          e.adminId,
          e.action.slice(0, 60),
          e.module.slice(0, 40),
          e.entityType.slice(0, 40),
          e.entityId ? String(e.entityId).slice(0, 64) : null,
          e.entityLabel || null,
          e.summary,
          e.before === undefined || e.before === null ? null : JSON.stringify(e.before),
          e.after === undefined || e.after === null ? null : JSON.stringify(e.after),
          e.reason ? e.reason.slice(0, 2000) : null,
          e.ip || null,
          e.userAgent ? e.userAgent.slice(0, 500) : null,
          e.metadata ? JSON.stringify(e.metadata) : null,
        ]
      );
    }
  },

  async list(f: ActivityFilters) {
    const { sql, params } = whereFor(f);
    const offset = (f.page - 1) * f.limit;
    const [rows, count] = await Promise.all([
      query(`${SELECT} ${FROM} ${sql} ORDER BY l.created_at DESC, l.id DESC LIMIT ${f.limit} OFFSET ${offset}`, params),
      query(`SELECT COUNT(*)::int AS total ${FROM} ${sql}`, params),
    ]);
    return {
      items: rows.rows.map(withSummary),
      pagination: { page: f.page, limit: f.limit, total: count.rows[0]?.total ?? 0 },
    };
  },

  /** Filter options and header numbers. */
  async meta() {
    const [modules, actions, admins, stats] = await Promise.all([
      query(`SELECT ${MODULE_SQL} AS value, COUNT(*)::int AS count FROM admin_audit_logs l GROUP BY 1 ORDER BY 2 DESC`),
      query(`SELECT l.action AS value, ${MODULE_SQL} AS module, COUNT(*)::int AS count FROM admin_audit_logs l GROUP BY 1, 2 ORDER BY 3 DESC`),
      query(
        `SELECT l.admin_id AS id, COALESCE(MAX(a.name), MAX(l.admin_name), 'Unknown admin') AS name, COUNT(*)::int AS count
           FROM admin_audit_logs l LEFT JOIN admin_users a ON a.id = l.admin_id
          WHERE l.admin_id IS NOT NULL GROUP BY l.admin_id ORDER BY name`
      ),
      query(
        `SELECT
           COUNT(*) FILTER (WHERE l.created_at >= date_trunc('day', NOW() AT TIME ZONE ${IST}) AT TIME ZONE ${IST})::int AS today,
           COUNT(DISTINCT l.admin_id) FILTER (WHERE l.created_at >= date_trunc('day', NOW() AT TIME ZONE ${IST}) AT TIME ZONE ${IST})::int AS admins_today,
           COUNT(*) FILTER (WHERE l.created_at >= NOW() - INTERVAL '7 days' AND l.action = ANY($1::text[]))::int AS sensitive_7d,
           COUNT(*) FILTER (WHERE l.created_at >= NOW() - INTERVAL '7 days')::int AS week
         FROM admin_audit_logs l`,
        [SENSITIVE_ACTIONS]
      ),
    ]);
    return {
      modules: modules.rows.map((m: { value: string; count: number }) => ({ ...m, label: MODULE_LABELS[m.value] || humanize(m.value) })),
      actions: actions.rows.map((a: { value: string; module: string; count: number }) => ({
        ...a,
        module: a.module || ACTION_MODULE[a.value],
        label: actionLabel(a.value),
        sensitive: SENSITIVE_ACTIONS.includes(a.value),
      })),
      admins: admins.rows,
      stats: stats.rows[0] || { today: 0, admins_today: 0, sensitive_7d: 0, week: 0 },
    };
  },

  /** Up to `cap` rows for CSV, newest first, times in India time. */
  async exportRows(f: Omit<ActivityFilters, 'page' | 'limit'>, cap = 5000) {
    const { sql, params } = whereFor(f);
    const r = await query(
      `SELECT to_char(l.created_at AT TIME ZONE ${IST}, 'YYYY-MM-DD HH24:MI:SS') AS time_ist, l.action,
              ${MODULE_SQL} AS module, l.entity_type, l.entity_id, l.entity_label, l.summary, l.reason,
              COALESCE(a.name, l.admin_name) AS admin_name, a.email AS admin_email, COALESCE(r.name, a.role) AS admin_role,
              host(l.ip_address) AS ip
         ${FROM} ${sql} ORDER BY l.created_at DESC, l.id DESC LIMIT ${cap}`,
      params
    );
    return r.rows.map((row: Row) => withSummary(row));
  },
};
