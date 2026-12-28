import { query } from '../../shared/database';
import { logger } from '../../shared/logger';

export type DriverHistoryAction = 'status_change' | 'forced_offline';

export interface DriverHistoryEntry {
  id: string;
  driver_id: string;
  action: DriverHistoryAction;
  old_status: string | null;
  new_status: string | null;
  reason: string | null;
  actor_id: string | null;
  actor_name: string | null;
  actor_role: string | null;
  created_at: string;
}

export interface DriverNote {
  id: string;
  driver_id: string;
  body: string;
  author_id: string | null;
  author_name: string | null;
  created_at: string;
}

export const NOTE_MAX_LENGTH = 2000;

let tablesReady: Promise<void> | null = null;

/**
 * Creates the history and notes tables on first use (the ride-pricing module does the same).
 * Both are additive: nothing existing is altered.
 */
function ensureTables(): Promise<void> {
  if (!tablesReady) {
    tablesReady = query(`
      CREATE TABLE IF NOT EXISTS driver_status_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id UUID NOT NULL,
        action VARCHAR(30) NOT NULL CHECK (action IN ('status_change', 'forced_offline')),
        old_status VARCHAR(40),
        new_status VARCHAR(40),
        reason TEXT,
        actor_id UUID,
        actor_role VARCHAR(40),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_driver_status_history_driver
        ON driver_status_history (driver_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS driver_admin_notes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        driver_id UUID NOT NULL,
        body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND ${NOTE_MAX_LENGTH}),
        author_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        deleted_at TIMESTAMPTZ,
        deleted_by UUID
      );
      CREATE INDEX IF NOT EXISTS idx_driver_admin_notes_driver
        ON driver_admin_notes (driver_id, created_at DESC) WHERE deleted_at IS NULL;
    `)
      .then(() => undefined)
      .catch((err) => {
        tablesReady = null; // try again next time
        logger.error(`Driver history/notes table setup failed: ${err.message}`);
        throw err;
      });
  }
  return tablesReady;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Admin ids are UUIDs; anything else (e.g. a system actor) is stored as null. */
const actorUuid = (id?: string | null) => (id && UUID_RE.test(id) ? id : null);

export const DriverAdminRepository = {
  async addHistory(entry: {
    driverId: string;
    action: DriverHistoryAction;
    oldStatus?: string | null;
    newStatus?: string | null;
    reason?: string | null;
    actorId?: string | null;
    actorRole?: string | null;
  }): Promise<void> {
    await ensureTables();
    await query(
      `INSERT INTO driver_status_history (driver_id, action, old_status, new_status, reason, actor_id, actor_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        entry.driverId,
        entry.action,
        entry.oldStatus ?? null,
        entry.newStatus ?? null,
        entry.reason?.trim() || null,
        actorUuid(entry.actorId),
        entry.actorRole ?? null,
      ]
    );
  },

  async listHistory(driverId: string, limit = 100): Promise<DriverHistoryEntry[]> {
    await ensureTables();
    const res = await query(
      `SELECT h.id, h.driver_id, h.action, h.old_status, h.new_status, h.reason,
              h.actor_id, h.actor_role, h.created_at, a.name AS actor_name
       FROM driver_status_history h
       LEFT JOIN admin_users a ON a.id = h.actor_id
       WHERE h.driver_id = $1
       ORDER BY h.created_at DESC
       LIMIT $2`,
      [driverId, limit]
    );
    return res.rows;
  },

  async listNotes(driverId: string): Promise<DriverNote[]> {
    await ensureTables();
    const res = await query(
      `SELECT n.id, n.driver_id, n.body, n.author_id, n.created_at, a.name AS author_name
       FROM driver_admin_notes n
       LEFT JOIN admin_users a ON a.id = n.author_id
       WHERE n.driver_id = $1 AND n.deleted_at IS NULL
       ORDER BY n.created_at DESC
       LIMIT 200`,
      [driverId]
    );
    return res.rows;
  },

  async addNote(driverId: string, body: string, authorId?: string | null): Promise<DriverNote> {
    await ensureTables();
    const res = await query(
      `WITH n AS (
         INSERT INTO driver_admin_notes (driver_id, body, author_id) VALUES ($1, $2, $3)
         RETURNING id, driver_id, body, author_id, created_at
       )
       SELECT n.*, a.name AS author_name FROM n LEFT JOIN admin_users a ON a.id = n.author_id`,
      [driverId, body, actorUuid(authorId)]
    );
    return res.rows[0];
  },

  async findNote(driverId: string, noteId: string): Promise<DriverNote | null> {
    await ensureTables();
    if (!UUID_RE.test(noteId)) return null;
    const res = await query(
      `SELECT id, driver_id, body, author_id, created_at FROM driver_admin_notes
       WHERE id = $1 AND driver_id = $2 AND deleted_at IS NULL`,
      [noteId, driverId]
    );
    return res.rows[0] ?? null;
  },

  /** Soft delete, so a removed note can still be recovered from the table if needed. */
  async deleteNote(noteId: string, deletedBy?: string | null): Promise<void> {
    await ensureTables();
    await query(`UPDATE driver_admin_notes SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1`, [
      noteId,
      actorUuid(deletedBy),
    ]);
  },
};
