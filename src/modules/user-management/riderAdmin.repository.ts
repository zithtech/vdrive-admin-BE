import { query } from '../../shared/database';
import { logger } from '../../shared/logger';

export type RiderHistoryAction = 'status_change' | 'deleted';

export interface RiderHistoryEntry {
  id: string;
  user_id: string;
  action: RiderHistoryAction;
  old_status: string | null;
  new_status: string | null;
  reason: string | null;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  created_at: string;
}

export interface RiderNote {
  id: string;
  user_id: string;
  body: string;
  author_id: string | null;
  author_name: string | null;
  created_at: string;
}

export const NOTE_MAX_LENGTH = 2000;

let tablesReady: Promise<void> | null = null;

/**
 * Creates the rider history and notes tables on first use, as the driver ones are.
 * Both are additive: nothing existing is altered.
 */
function ensureTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = query(`
      CREATE TABLE IF NOT EXISTS rider_status_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL,
        action VARCHAR(30) NOT NULL CHECK (action IN ('status_change', 'deleted')),
        old_status VARCHAR(40),
        new_status VARCHAR(40),
        reason TEXT,
        actor_id UUID,
        actor_role VARCHAR(40),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_rider_status_history_user
        ON rider_status_history (user_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS rider_admin_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID NOT NULL,
        body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND ${NOTE_MAX_LENGTH}),
        author_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ,
        deleted_by UUID
      );
      CREATE INDEX IF NOT EXISTS idx_rider_admin_notes_user
        ON rider_admin_notes (user_id, created_at DESC) WHERE deleted_at IS NULL;
    `)
      .then(() => undefined)
      .catch((err) => {
        tablesReady = null; // try again next time
        logger.error(`Rider history/notes table setup failed: ${err.message}`);
        throw err;
      });
  }
  return tablesReady;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Admin ids are UUIDs; anything else (e.g. a system actor) is stored as null. */
const actorUuid = (id?: string | null) => (id && UUID_RE.test(id) ? id : null);

export const RiderAdminRepository = {
  /** The rider's status, or null when there is no such rider (or the account was deleted). */
  async currentStatus(userId: string): Promise<string | null> {
    if (!UUID_RE.test(userId)) return null;
    const res = await query(
      `SELECT status::text AS status FROM users WHERE id = $1 AND is_deleted = false AND status::text <> 'deleted'`,
      [userId]
    );
    return res.rows[0]?.status ?? null;
  },

  /**
   * Sets the status. `notes` is what the rider's app shows when it refuses them, so it holds the
   * reason for a restriction and is cleared on activation. Null when the rider wasn't found.
   */
  async setStatus(userId: string, status: string, note: string | null): Promise<string | null> {
    const res = await query(
      `UPDATE users SET status = $2, notes = $3, updated_at = NOW()
       WHERE id = $1 AND is_deleted = false AND status::text <> 'deleted'
       RETURNING status::text AS status`,
      [userId, status, note]
    );
    return res.rows[0]?.status ?? null;
  },

  /** Whether the rider has a trip between acceptance and its end. */
  async hasTripInProgress(userId: string, inProgress: readonly string[]): Promise<boolean> {
    const res = await query(
      `SELECT EXISTS (
         SELECT 1 FROM trips WHERE user_id = $1 AND trip_status::text = ANY($2::text[])
       ) AS on_trip`,
      [userId, inProgress]
    );
    return Boolean(res.rows[0]?.on_trip);
  },

  async addHistory(entry: {
    userId: string;
    action: RiderHistoryAction;
    oldStatus?: string | null;
    newStatus?: string | null;
    reason?: string | null;
    actorId?: string | null;
    actorRole?: string | null;
  }): Promise<void> {
    await ensureTables();
    await query(
      `INSERT INTO rider_status_history (user_id, action, old_status, new_status, reason, actor_id, actor_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.userId,
        entry.action,
        entry.oldStatus ?? null,
        entry.newStatus ?? null,
        entry.reason?.trim() || null,
        actorUuid(entry.actorId),
        entry.actorRole ?? null,
      ]
    );
  },

  async listHistory(userId: string, limit = 100): Promise<RiderHistoryEntry[]> {
    await ensureTables();
    const res = await query(
      `SELECT h.id, h.user_id, h.action, h.old_status, h.new_status, h.reason,
              h.actor_id, h.actor_role, h.created_at, a.name AS actor_name
       FROM rider_status_history h
       LEFT JOIN admin_users a ON a.id = h.actor_id
       WHERE h.user_id = $1
       ORDER BY h.created_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return res.rows;
  },

  async listNotes(userId: string): Promise<RiderNote[]> {
    await ensureTables();
    const res = await query(
      `SELECT n.id, n.user_id, n.body, n.author_id, n.created_at, a.name AS author_name
       FROM rider_admin_notes n
       LEFT JOIN admin_users a ON a.id = n.author_id
       WHERE n.user_id = $1 AND n.deleted_at IS NULL
       ORDER BY n.created_at DESC
       LIMIT 200`,
      [userId]
    );
    return res.rows;
  },

  async addNote(userId: string, body: string, authorId?: string | null): Promise<RiderNote> {
    await ensureTables();
    const res = await query(
      `WITH n AS (
         INSERT INTO rider_admin_notes (user_id, body, author_id) VALUES ($1, $2, $3)
         RETURNING id, user_id, body, author_id, created_at
       )
       SELECT n.*, a.name AS author_name FROM n LEFT JOIN admin_users a ON a.id = n.author_id`,
      [userId, body, actorUuid(authorId)]
    );
    return res.rows[0];
  },

  async findNote(userId: string, noteId: string): Promise<RiderNote | null> {
    await ensureTables();
    if (!UUID_RE.test(noteId)) return null;
    const res = await query(
      `SELECT id, user_id, body, author_id, created_at FROM rider_admin_notes
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [noteId, userId]
    );
    return res.rows[0] ?? null;
  },

  /** Soft delete, so a removed note can still be recovered from the table if needed. */
  async deleteNote(noteId: string, deletedBy?: string | null): Promise<void> {
    await ensureTables();
    await query(`UPDATE rider_admin_notes SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1`, [
      noteId,
      actorUuid(deletedBy),
    ]);
  },
};
