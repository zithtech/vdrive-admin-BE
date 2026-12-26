import { query } from '../../shared/database';

/**
 * Admin inbox for support tickets. Driver tickets and rider tickets live in separate tables
 * with the same shape, so every query is written once and pointed at the right pair.
 * Needs migration 20261224000001_support_ticket_handling.sql (assigned_to, needs_info_at, resolved_by).
 */
export type SupportSide = 'driver' | 'user';

const SIDES = {
  driver: {
    tickets: 'support_tickets',
    messages: 'support_messages',
    person: `LEFT JOIN drivers d ON d.id = st.driver_id`,
    personCols: `d.full_name AS driver_name, d.phone_number AS driver_phone, d.t2d_id AS t2driver`,
    // Messages written by the person who opened the ticket.
    fromPerson: `('driver')`,
  },
  user: {
    tickets: 'user_support_tickets',
    messages: 'user_support_messages',
    person: `LEFT JOIN users u ON u.id = st.user_id`,
    personCols: `u.full_name AS user_name, u.phone_number AS user_phone`,
    fromPerson: `('user', 'customer')`,
  },
} as const;

export const ACTIVE_STATUSES = ['open', 'in_progress'];

const inboxSelect = (side: SupportSide) => {
  const s = SIDES[side];
  return `
    SELECT st.*, ${s.personCols},
      au.name AS assigned_name,
      rb.name AS resolved_by_name,
      lm.sender_type AS last_sender_type,
      LEFT(lm.message, 160) AS last_message,
      lm.created_at AS last_message_at,
      CASE WHEN st.status IN ('open', 'in_progress') THEN COALESCE(ur.unread, 0) ELSE 0 END::int AS unread_count,
      pm.last_person_message_at,
      fr.first_response_at
    FROM ${s.tickets} st
    ${s.person}
    LEFT JOIN admin_users au ON au.id = st.assigned_to
    LEFT JOIN admin_users rb ON rb.id = st.resolved_by
    LEFT JOIN LATERAL (
      SELECT m.sender_type, m.message, m.created_at FROM ${s.messages} m
      WHERE m.ticket_id = st.id AND m.sender_type NOT IN ('system', 'bot')
      ORDER BY m.created_at DESC LIMIT 1
    ) lm ON true
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS unread FROM ${s.messages} m
      WHERE m.ticket_id = st.id AND m.sender_type IN ${s.fromPerson} AND m.is_read = false
    ) ur ON true
    LEFT JOIN LATERAL (
      SELECT MAX(m.created_at) AS last_person_message_at FROM ${s.messages} m
      WHERE m.ticket_id = st.id AND m.sender_type IN ${s.fromPerson}
    ) pm ON true
    LEFT JOIN LATERAL (
      SELECT MIN(m.created_at) AS first_response_at FROM ${s.messages} m
      WHERE m.ticket_id = st.id AND m.sender_type = 'admin'
    ) fr ON true
  `;
};

export interface ManagePatch {
  assigned_to?: string | null;
  priority?: string;
  category?: string;
  admin_notes?: string | null;
  needs_info?: boolean;
}

export const SupportInboxRepository = {
  async list(side: SupportSide, opts: { limit: number; offset: number; status?: string }) {
    const s = SIDES[side];
    const params: unknown[] = [];
    let where = '';
    if (opts.status) {
      params.push(opts.status);
      where = `WHERE st.status = $1`;
    }
    const countSql = `SELECT COUNT(*)::int AS total FROM ${s.tickets} st ${where}`;
    const dataSql = `${inboxSelect(side)} ${where}
      ORDER BY COALESCE(lm.created_at, st.updated_at, st.created_at) DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const [count, data] = await Promise.all([
      query(countSql, params),
      query(dataSql, [...params, opts.limit, opts.offset]),
    ]);
    return { tickets: data.rows, total: count.rows[0]?.total ?? 0 };
  },

  async findById(side: SupportSide, id: string) {
    const result = await query(`${inboxSelect(side)} WHERE st.id = $1`, [id]);
    return result.rows[0] || null;
  },

  /** Ownership and triage. Only open / in-progress tickets can be changed. */
  async manage(side: SupportSide, id: string, patch: ManagePatch) {
    const s = SIDES[side];
    const sets: string[] = [];
    const values: unknown[] = [id];
    const add = (sql: string, v: unknown) => {
      values.push(v);
      sets.push(sql.replace('?', `$${values.length}`));
    };

    if (patch.assigned_to !== undefined) {
      add('assigned_to = ?', patch.assigned_to);
      sets.push(patch.assigned_to ? 'assigned_at = CURRENT_TIMESTAMP' : 'assigned_at = NULL');
      // Taking a ticket means someone is working on it.
      if (patch.assigned_to) sets.push(`status = CASE WHEN status = 'open' THEN 'in_progress' ELSE status END`);
      else sets.push(`status = CASE WHEN status = 'in_progress' THEN 'open' ELSE status END`);
    }
    if (patch.priority !== undefined) add('priority = ?', patch.priority);
    if (patch.category !== undefined) add('category = ?', patch.category);
    if (patch.admin_notes !== undefined) add('admin_notes = ?', patch.admin_notes || null);
    if (patch.needs_info !== undefined) sets.push(patch.needs_info ? 'needs_info_at = CURRENT_TIMESTAMP' : 'needs_info_at = NULL');

    if (!sets.length) return this.findById(side, id);

    const result = await query(
      `UPDATE ${s.tickets} SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status IN ('open', 'in_progress') RETURNING id`,
      values
    );
    if (!result.rowCount) return null;
    return this.findById(side, id);
  },

  async resolve(side: SupportSide, id: string, adminId: string, notes?: string | null) {
    const s = SIDES[side];
    const result = await query(
      `UPDATE ${s.tickets}
       SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP, resolved_by = $2,
           admin_notes = COALESCE($3, admin_notes), needs_info_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status IN ('open', 'in_progress') RETURNING id`,
      [id, adminId, notes || null]
    );
    if (!result.rowCount) return null;
    return this.findById(side, id);
  },

  /** Marks everything the driver / rider has sent on this ticket as read by the team. */
  async markRead(side: SupportSide, id: string) {
    const s = SIDES[side];
    const result = await query(
      `UPDATE ${s.messages} SET is_read = true
       WHERE ticket_id = $1 AND sender_type IN ${s.fromPerson} AND is_read = false`,
      [id]
    );
    return result.rowCount || 0;
  },

  async exists(side: SupportSide, id: string) {
    const result = await query(`SELECT 1 FROM ${SIDES[side].tickets} WHERE id = $1`, [id]);
    return (result.rowCount || 0) > 0;
  },

  /** Admins who can work tickets: super admins, plus roles with support_tickets:update. */
  async agents() {
    const result = await query(
      `SELECT u.id, u.name, u.role
       FROM admin_users u
       WHERE u.is_deleted = false AND (
         u.role = 'super_admin' OR EXISTS (
           SELECT 1 FROM role_permissions rp
           JOIN permissions p ON p.id = rp.permission_id
           WHERE rp.role_id = u.role_id AND p.module = 'support_tickets' AND p.action = 'update'
         )
       )
       ORDER BY u.name ASC`
    );
    return result.rows;
  },

  /** Queue sizes for badges: active (open + in progress), unassigned and unread, per side. */
  async counts() {
    const one = async (side: SupportSide) => {
      const s = SIDES[side];
      const r = await query(
        `SELECT
           COUNT(*) FILTER (WHERE st.status IN ('open', 'in_progress'))::int AS active,
           COUNT(*) FILTER (WHERE st.status IN ('open', 'in_progress') AND st.assigned_to IS NULL)::int AS unassigned,
           COUNT(*) FILTER (WHERE st.status IN ('open', 'in_progress') AND EXISTS (
             SELECT 1 FROM ${s.messages} m WHERE m.ticket_id = st.id AND m.sender_type IN ${s.fromPerson} AND m.is_read = false
           ))::int AS unread
         FROM ${s.tickets} st`
      );
      return r.rows[0];
    };
    const [driver, user] = await Promise.all([one('driver'), one('user')]);
    return { driver, user };
  },

  /** Open workload per admin, for the assign menu. */
  async openLoad() {
    const result = await query(
      `SELECT assigned_to, COUNT(*)::int AS open_count FROM (
         SELECT assigned_to FROM support_tickets WHERE status IN ('open', 'in_progress') AND assigned_to IS NOT NULL
         UNION ALL
         SELECT assigned_to FROM user_support_tickets WHERE status IN ('open', 'in_progress') AND assigned_to IS NOT NULL
       ) t GROUP BY assigned_to`
    );
    return result.rows as { assigned_to: string; open_count: number }[];
  },
};
