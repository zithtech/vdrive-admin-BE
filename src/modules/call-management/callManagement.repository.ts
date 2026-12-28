import type { PoolClient } from 'pg';
import { query, pool } from '../../shared/database';

/**
 * Support call desk. Needs migration 20261224000002_support_calls.sql.
 * Calls are logged by admins today; a telephony provider can write into the same tables later.
 */

export type PartyType = 'driver' | 'user' | 'unknown';
export type FinalOutcome = 'resolved' | 'follow_up' | 'no_answer' | 'busy' | 'wrong_number' | 'escalated';

/** Outcomes where the conversation actually happened and the caller's issue is handled. */
const CLOSES_CALLBACK: FinalOutcome[] = ['resolved', 'escalated', 'wrong_number'];

export interface LogCallInput {
  direction: 'inbound' | 'outbound';
  party_type: PartyType;
  driver_id?: string | null;
  user_id?: string | null;
  phone_number: string;
  caller_name?: string | null;
  reason: string;
  outcome: FinalOutcome;
  duration_seconds?: number | null;
  notes?: string | null;
  trip_code?: string | null;
  ticket_id?: string | null;
  callback_id?: string | null;
  started_at?: string | null;
  /** Book a callback from this call (follow-up, no answer, busy). */
  schedule?: { due_at: string; assigned_to?: string | null; priority?: string; notes?: string | null } | null;
  /** When working a callback that didn't connect: try again at this time. */
  retry_at?: string | null;
}

export interface CallbackInput {
  party_type: PartyType;
  driver_id?: string | null;
  user_id?: string | null;
  phone_number: string;
  caller_name?: string | null;
  reason: string;
  notes?: string | null;
  priority?: string;
  due_at: string;
  assigned_to?: string | null;
}

const PERSON_COLS = `
  d.full_name AS driver_name, d.t2d_id AS t2driver,
  u.full_name AS user_name, u.user_code AS user_code
`;

const CALL_SELECT = `
  SELECT c.*, ${PERSON_COLS}, h.name AS handled_by_name
  FROM support_calls c
  LEFT JOIN drivers d ON d.id = c.driver_id
  LEFT JOIN users u ON u.id = c.user_id
  LEFT JOIN admin_users h ON h.id = c.handled_by
`;

const CALLBACK_SELECT = `
  SELECT cb.*, ${PERSON_COLS}, a.name AS assigned_name, cr.name AS created_by_name, cp.name AS completed_by_name
  FROM support_callbacks cb
  LEFT JOIN drivers d ON d.id = cb.driver_id
  LEFT JOIN users u ON u.id = cb.user_id
  LEFT JOIN admin_users a ON a.id = cb.assigned_to
  LEFT JOIN admin_users cr ON cr.id = cb.created_by
  LEFT JOIN admin_users cp ON cp.id = cb.completed_by
`;

/** Keeps only the person matching party_type, so a call never points at both a driver and a rider. */
const party = (p: { party_type: PartyType; driver_id?: string | null; user_id?: string | null }) => ({
  driver_id: p.party_type === 'driver' ? p.driver_id || null : null,
  user_id: p.party_type === 'user' ? p.user_id || null : null,
});

const searchClause = (alias: string, params: unknown[], q?: string) => {
  if (!q?.trim()) return '';
  params.push(`%${q.trim().toLowerCase()}%`);
  const i = params.length;
  return ` AND (LOWER(${alias}.phone_number) LIKE $${i} OR LOWER(COALESCE(${alias}.caller_name, '')) LIKE $${i}
    OR LOWER(COALESCE(d.full_name, '')) LIKE $${i} OR LOWER(COALESCE(u.full_name, '')) LIKE $${i}
    OR LOWER(COALESCE(d.t2d_id, '')) LIKE $${i} OR LOWER(COALESCE(u.user_code, '')) LIKE $${i}
    OR LOWER(${alias}.reason) LIKE $${i} OR LOWER(COALESCE(${alias}.notes, '')) LIKE $${i})`;
};

/** What a call result does to callbacks: close / count the one it answered, or book a new one. */
type CallbackEffectsInput = Pick<LogCallInput, 'callback_id' | 'outcome' | 'retry_at' | 'schedule' | 'party_type' | 'driver_id' | 'user_id' | 'phone_number' | 'caller_name' | 'reason' | 'notes'>;

async function applyCallbackEffects(client: PoolClient, callId: string, input: CallbackEffectsInput, adminId: string) {
  const p = party(input);
  const callbackIds: string[] = [];
  if (input.callback_id) {
    if (CLOSES_CALLBACK.includes(input.outcome)) {
      await client.query(
        `UPDATE support_callbacks SET status = 'done', attempts = attempts + 1, last_attempt_at = CURRENT_TIMESTAMP,
           completed_at = CURRENT_TIMESTAMP, completed_by = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'pending'`,
        [input.callback_id, adminId]
      );
    } else {
      // Didn't reach them (or still open): count the attempt and optionally move the due time.
      await client.query(
        `UPDATE support_callbacks SET attempts = attempts + 1, last_attempt_at = CURRENT_TIMESTAMP,
           due_at = COALESCE($2::timestamptz, due_at), updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'pending'`,
        [input.callback_id, input.retry_at || null]
      );
    }
    callbackIds.push(input.callback_id);
  }

  if (input.schedule && !input.callback_id) {
    const cb = await client.query(
      `INSERT INTO support_callbacks
        (party_type, driver_id, user_id, phone_number, caller_name, reason, notes, priority, due_at, assigned_to, created_by, source_call_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [
        input.party_type,
        p.driver_id,
        p.user_id,
        input.phone_number,
        input.caller_name || null,
        input.reason,
        input.schedule.notes || input.notes || null,
        input.schedule.priority || 'medium',
        input.schedule.due_at,
        input.schedule.assigned_to === undefined ? adminId : input.schedule.assigned_to,
        adminId,
        callId,
      ]
    );
    callbackIds.push(cb.rows[0].id);
  }

  return callbackIds;
}

export const CallManagementRepository = {
  async listCalls(opts: { limit: number; offset: number; q?: string; outcome?: string; party?: string; from?: string; to?: string; handledBy?: string }) {
    const params: unknown[] = [];
    let where = 'WHERE 1=1';
    if (opts.outcome) {
      params.push(opts.outcome);
      where += ` AND c.outcome = $${params.length}`;
    }
    if (opts.party) {
      params.push(opts.party);
      where += ` AND c.party_type = $${params.length}`;
    }
    if (opts.from) {
      params.push(opts.from);
      where += ` AND c.started_at >= $${params.length}`;
    }
    if (opts.to) {
      params.push(opts.to);
      where += ` AND c.started_at < $${params.length}`;
    }
    if (opts.handledBy) {
      params.push(opts.handledBy);
      where += ` AND c.handled_by = $${params.length}`;
    }
    where += searchClause('c', params, opts.q);

    const from = `FROM support_calls c LEFT JOIN drivers d ON d.id = c.driver_id LEFT JOIN users u ON u.id = c.user_id`;
    const [count, rows] = await Promise.all([
      query(`SELECT COUNT(*)::int AS total ${from} ${where}`, params),
      query(`${CALL_SELECT} ${where} ORDER BY c.started_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, opts.limit, opts.offset]),
    ]);
    return { calls: rows.rows, total: count.rows[0]?.total ?? 0 };
  },

  async findCall(id: string) {
    const r = await query(`${CALL_SELECT} WHERE c.id = $1`, [id]);
    return r.rows[0] || null;
  },

  async listCallbacks(opts: { status?: string; q?: string; assignedTo?: string; limit: number }) {
    const params: unknown[] = [];
    let where = 'WHERE 1=1';
    if (opts.status) {
      params.push(opts.status);
      where += ` AND cb.status = $${params.length}`;
    }
    if (opts.assignedTo) {
      params.push(opts.assignedTo);
      where += ` AND cb.assigned_to = $${params.length}`;
    }
    where += searchClause('cb', params, opts.q);
    params.push(opts.limit);
    const order = opts.status === 'pending' ? 'cb.due_at ASC' : 'COALESCE(cb.completed_at, cb.updated_at) DESC';
    const r = await query(`${CALLBACK_SELECT} ${where} ORDER BY ${order} LIMIT $${params.length}`, params);
    return r.rows;
  },

  async findCallback(id: string) {
    const r = await query(`${CALLBACK_SELECT} WHERE cb.id = $1`, [id]);
    return r.rows[0] || null;
  },

  /**
   * Logs a call and, in the same transaction, updates the callback it answered
   * and/or books a new one. Returns { callId, callbackIds }.
   */
  async logCall(input: LogCallInput, adminId: string) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const p = party(input);
      const call = await client.query(
        `INSERT INTO support_calls
          (direction, party_type, driver_id, user_id, phone_number, caller_name, reason, outcome,
           duration_seconds, notes, trip_code, ticket_id, callback_id, handled_by, started_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, COALESCE($15::timestamptz, CURRENT_TIMESTAMP))
         RETURNING id`,
        [
          input.direction,
          input.party_type,
          p.driver_id,
          p.user_id,
          input.phone_number,
          input.caller_name || null,
          input.reason,
          input.outcome,
          input.duration_seconds ?? null,
          input.notes || null,
          input.trip_code || null,
          input.ticket_id || null,
          input.callback_id || null,
          adminId,
          input.started_at || null,
        ]
      );
      const callId: string = call.rows[0].id;
      const callbackIds = await applyCallbackEffects(client, callId, input, adminId);

      await client.query('COMMIT');
      return { callId, callbackIds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async updateCall(id: string, patch: { outcome?: string; notes?: string | null; reason?: string; duration_seconds?: number | null; trip_code?: string | null }) {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      values.push(v);
      sets.push(`${k} = $${values.length}`);
    }
    if (!sets.length) return this.findCall(id);
    const r = await query(`UPDATE support_calls SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING id`, values);
    return r.rowCount ? this.findCall(id) : null;
  },

  async createCallback(input: CallbackInput, adminId: string) {
    const p = party(input);
    const r = await query(
      `INSERT INTO support_callbacks
        (party_type, driver_id, user_id, phone_number, caller_name, reason, notes, priority, due_at, assigned_to, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [
        input.party_type,
        p.driver_id,
        p.user_id,
        input.phone_number,
        input.caller_name || null,
        input.reason,
        input.notes || null,
        input.priority || 'medium',
        input.due_at,
        input.assigned_to === undefined ? adminId : input.assigned_to,
        adminId,
      ]
    );
    return this.findCallback(r.rows[0].id);
  },

  /** Reschedule, reassign, re-prioritise or cancel an open callback. */
  async updateCallback(id: string, patch: { due_at?: string; assigned_to?: string | null; priority?: string; notes?: string | null; status?: 'cancelled'; cancel_reason?: string | null }, adminId: string) {
    const sets: string[] = [];
    const values: unknown[] = [id];
    const add = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.due_at !== undefined) add('due_at', patch.due_at);
    if (patch.assigned_to !== undefined) add('assigned_to', patch.assigned_to);
    if (patch.priority !== undefined) add('priority', patch.priority);
    if (patch.notes !== undefined) add('notes', patch.notes || null);
    if (patch.status === 'cancelled') {
      sets.push(`status = 'cancelled'`, 'completed_at = CURRENT_TIMESTAMP');
      add('completed_by', adminId);
      add('cancel_reason', patch.cancel_reason || null);
    }
    if (!sets.length) return this.findCallback(id);
    const r = await query(
      `UPDATE support_callbacks SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND status = 'pending' RETURNING id`,
      values
    );
    return r.rowCount ? this.findCallback(id) : null;
  },

  async callbackExists(id: string) {
    const r = await query(`SELECT status FROM support_callbacks WHERE id = $1`, [id]);
    return r.rows[0]?.status as string | undefined;
  },

  /** Find the person on the line by phone, name or ID. Phone matches ignore spaces, dashes and +91. */
  async lookup(q: string) {
    const digits = q.replace(/\D/g, '').replace(/^91(?=\d{10}$)/, '');
    const like = `%${q.trim().toLowerCase()}%`;
    const phoneLike = digits.length >= 4 ? `%${digits}%` : null;
    const [drivers, users] = await Promise.all([
      query(
        `SELECT 'driver' AS party_type, d.id, d.full_name AS name, d.phone_number, d.t2d_id AS code, d.status::text AS status
         FROM drivers d
         WHERE LOWER(COALESCE(d.full_name, '')) LIKE $1 OR LOWER(COALESCE(d.t2d_id, '')) LIKE $1
            OR ($2::text IS NOT NULL AND regexp_replace(COALESCE(d.phone_number, ''), '\\D', '', 'g') LIKE $2)
         ORDER BY d.full_name NULLS LAST LIMIT 6`,
        [like, phoneLike]
      ),
      query(
        `SELECT 'user' AS party_type, u.id, u.full_name AS name, u.phone_number, u.user_code AS code, u.status::text AS status
         FROM users u
         WHERE LOWER(COALESCE(u.full_name, '')) LIKE $1 OR LOWER(COALESCE(u.user_code, '')) LIKE $1
            OR ($2::text IS NOT NULL AND regexp_replace(COALESCE(u.phone_number, ''), '\\D', '', 'g') LIKE $2)
         ORDER BY u.full_name NULLS LAST LIMIT 6`,
        [like, phoneLike]
      ),
    ]);
    return [...drivers.rows, ...users.rows];
  },

  /** Recent calls and open callbacks for one driver / rider (for their profile and the log-call form). */
  async personHistory(partyType: 'driver' | 'user', id: string) {
    const col = partyType === 'driver' ? 'driver_id' : 'user_id';
    const [calls, callbacks] = await Promise.all([
      query(`${CALL_SELECT} WHERE c.${col} = $1 ORDER BY c.started_at DESC LIMIT 20`, [id]),
      query(`${CALLBACK_SELECT} WHERE cb.${col} = $1 AND cb.status = 'pending' ORDER BY cb.due_at ASC`, [id]),
    ]);
    return { calls: calls.rows, openCallbacks: callbacks.rows };
  },

  async summary(adminId: string) {
    const r = await query(
      `SELECT
         (SELECT COUNT(*)::int FROM support_callbacks WHERE status = 'pending' AND due_at <= CURRENT_TIMESTAMP) AS callbacks_due,
         (SELECT COUNT(*)::int FROM support_callbacks WHERE status = 'pending') AS callbacks_open,
         (SELECT COUNT(*)::int FROM support_callbacks WHERE status = 'pending' AND assigned_to = $1) AS callbacks_mine,
         (SELECT COUNT(*)::int FROM support_callbacks WHERE status = 'pending' AND assigned_to IS NULL) AS callbacks_unassigned,
         (SELECT MIN(due_at) FROM support_callbacks WHERE status = 'pending' AND due_at <= CURRENT_TIMESTAMP) AS oldest_due_at,
         (SELECT COUNT(*)::int FROM support_calls WHERE started_at >= date_trunc('day', CURRENT_TIMESTAMP)) AS calls_today,
         (SELECT COUNT(*)::int FROM support_calls WHERE started_at >= date_trunc('day', CURRENT_TIMESTAMP) AND outcome = 'resolved') AS resolved_today,
         (SELECT COUNT(*)::int FROM support_calls WHERE started_at >= date_trunc('day', CURRENT_TIMESTAMP) AND outcome IN ('no_answer', 'busy')) AS missed_today,
         (SELECT COUNT(*)::int FROM support_calls WHERE outcome = 'in_progress' AND (handled_by = $1 OR handled_by IS NULL)) AS needs_result,
         (SELECT ROUND(AVG(duration_seconds))::int FROM support_calls WHERE started_at >= CURRENT_TIMESTAMP - INTERVAL '7 days' AND duration_seconds > 0) AS avg_duration_7d`,
      [adminId]
    );
    return r.rows[0];
  },
  /* ───────────── Telephony provider (Exotel) ───────────── */

  async adminPhone(adminId: string): Promise<string | null> {
    const r = await query(`SELECT contact FROM admin_users WHERE id = $1`, [adminId]);
    return (r.rows[0]?.contact as string) || null;
  },

  async setAdminPhone(adminId: string, phone: string) {
    await query(`UPDATE admin_users SET contact = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [adminId, phone]);
  },

  /** Admin whose phone number ends with these 10 digits (who answered an inbound call). */
  async adminByPhone(digits10: string): Promise<string | null> {
    if (digits10.length < 10) return null;
    const r = await query(
      `SELECT id FROM admin_users
       WHERE COALESCE(is_deleted, false) = false AND RIGHT(regexp_replace(COALESCE(contact, ''), '\\D', '', 'g'), 10) = $1
       LIMIT 1`,
      [digits10]
    );
    return (r.rows[0]?.id as string) || null;
  },

  /** Registered driver or rider with this number (drivers first). */
  async personByPhone(digits10: string): Promise<{ party_type: PartyType; driver_id: string | null; user_id: string | null }> {
    if (digits10.length < 10) return { party_type: 'unknown', driver_id: null, user_id: null };
    const d = await query(`SELECT id FROM drivers WHERE RIGHT(regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g'), 10) = $1 LIMIT 1`, [digits10]);
    if (d.rows[0]) return { party_type: 'driver', driver_id: d.rows[0].id, user_id: null };
    const u = await query(`SELECT id FROM users WHERE RIGHT(regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g'), 10) = $1 LIMIT 1`, [digits10]);
    if (u.rows[0]) return { party_type: 'user', driver_id: null, user_id: u.rows[0].id };
    return { party_type: 'unknown', driver_id: null, user_id: null };
  },

  /** Row for a call being placed through the provider; the result is recorded after the call. */
  async startProviderCall(
    input: { party_type: PartyType; driver_id?: string | null; user_id?: string | null; phone_number: string; caller_name?: string | null; reason: string; callback_id?: string | null },
    adminId: string,
    agentPhone: string
  ): Promise<string> {
    const p = party(input);
    const r = await query(
      `INSERT INTO support_calls
        (direction, party_type, driver_id, user_id, phone_number, caller_name, reason, outcome, callback_id, handled_by,
         provider, provider_status, agent_phone)
       VALUES ('outbound',$1,$2,$3,$4,$5,$6,'in_progress',$7,$8,'exotel','dialing',$9) RETURNING id`,
      [input.party_type, p.driver_id, p.user_id, input.phone_number, input.caller_name || null, input.reason, input.callback_id || null, adminId, agentPhone]
    );
    return r.rows[0].id;
  },

  async setProviderCall(id: string, sid: string, status: string) {
    await query(`UPDATE support_calls SET provider_call_id = $2, provider_status = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [id, sid, status]);
  },

  async deleteCall(id: string) {
    await query(`DELETE FROM support_calls WHERE id = $1 AND outcome = 'in_progress'`, [id]);
  },

  async callOutcome(id: string): Promise<string | undefined> {
    const r = await query(`SELECT outcome FROM support_calls WHERE id = $1`, [id]);
    return r.rows[0]?.outcome;
  },

  /** The agent records how a provider call (or an answered inbound call) went. */
  async completeCall(
    id: string,
    input: { reason: string; outcome: FinalOutcome; notes?: string | null; trip_code?: string | null; duration_seconds?: number | null; callback_id?: string | null; retry_at?: string | null; schedule?: LogCallInput['schedule'] },
    adminId: string
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(
        `UPDATE support_calls SET
           outcome = $2, reason = $3, notes = $4, trip_code = $5,
           duration_seconds = COALESCE(duration_seconds, $6),
           callback_id = COALESCE(callback_id, $7),
           handled_by = COALESCE(handled_by, $8),
           updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND outcome = 'in_progress'
         RETURNING *`,
        [id, input.outcome, input.reason, input.notes || null, input.trip_code || null, input.duration_seconds ?? null, input.callback_id || null, adminId]
      );
      const row = r.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }
      const callbackIds = await applyCallbackEffects(
        client,
        id,
        {
          callback_id: row.callback_id,
          outcome: input.outcome,
          retry_at: input.retry_at,
          schedule: input.schedule,
          party_type: row.party_type,
          driver_id: row.driver_id,
          user_id: row.user_id,
          phone_number: row.phone_number,
          caller_name: row.caller_name,
          reason: input.reason,
          notes: input.notes,
        },
        adminId
      );
      await client.query('COMMIT');
      return { callId: id, callbackIds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * Terminal status from the provider for a call we placed. Fills in length and recording;
   * when the person wasn't reached, records that straight away (and counts the callback attempt).
   */
  async applyOutboundStatus(sid: string, s: { status: string; result: 'connected' | 'agent_missed' | 'busy' | 'no_answer'; durationSeconds: number | null; recordingUrl: string | null }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT id, outcome, callback_id FROM support_calls WHERE provider_call_id = $1 FOR UPDATE`, [sid]);
      const call = cur.rows[0];
      if (!call) {
        await client.query('ROLLBACK');
        return null;
      }
      const autoOutcome = call.outcome === 'in_progress' && s.result !== 'connected' ? (s.result === 'busy' ? 'busy' : 'no_answer') : null;
      const providerStatus = s.result === 'connected' ? s.status : s.result;
      await client.query(
        `UPDATE support_calls SET
           provider_status = $2,
           duration_seconds = COALESCE($3, duration_seconds),
           recording_url = COALESCE($4, recording_url),
           outcome = COALESCE($5, outcome),
           notes = CASE WHEN $6::text IS NOT NULL AND notes IS NULL THEN $6 ELSE notes END,
           updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [call.id, providerStatus, s.durationSeconds, s.recordingUrl, autoOutcome, s.result === 'agent_missed' ? "Your phone didn't pick up, so the person was not called." : null]
      );
      // The person really was tried and didn't answer: count it on the callback.
      if (autoOutcome && call.callback_id && s.result !== 'agent_missed') {
        await client.query(
          `UPDATE support_callbacks SET attempts = attempts + 1, last_attempt_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND status = 'pending'`,
          [call.callback_id]
        );
      }
      await client.query('COMMIT');
      return { id: call.id as string, callbackId: (call.callback_id as string) || null };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  /**
   * A call to the support line (Exotel Passthru). Answered calls wait for the agent to record
   * the result; missed calls are logged and booked as a callback for the team.
   */
  async recordInbound(e: { sid: string; from: string; answered: boolean; status: string; durationSeconds: number | null; recordingUrl: string | null; agentDigits: string }) {
    const digits = e.from.replace(/\D/g, '').slice(-10);
    const phone = digits.length === 10 ? `+91${digits}` : e.from;
    const person = await this.personByPhone(digits);
    const agentId = e.answered ? await this.adminByPhone(e.agentDigits) : null;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query(
        `INSERT INTO support_calls
          (direction, party_type, driver_id, user_id, phone_number, reason, outcome, duration_seconds, handled_by,
           provider, provider_call_id, provider_status, recording_url, agent_phone)
         VALUES ('inbound',$1,$2,$3,$4,'general',$5,$6,$7,'exotel',$8,$9,$10,$11)
         ON CONFLICT (provider_call_id) DO UPDATE SET
           provider_status = EXCLUDED.provider_status,
           duration_seconds = COALESCE(EXCLUDED.duration_seconds, support_calls.duration_seconds),
           recording_url = COALESCE(EXCLUDED.recording_url, support_calls.recording_url),
           updated_at = CURRENT_TIMESTAMP
         RETURNING id, (xmax = 0) AS inserted`,
        [
          person.party_type,
          person.driver_id,
          person.user_id,
          phone,
          e.answered ? 'in_progress' : 'no_answer',
          e.durationSeconds,
          agentId,
          e.sid,
          e.status,
          e.recordingUrl,
          e.agentDigits || null,
        ]
      );
      const callId: string = r.rows[0].id;
      let callbackId: string | null = null;

      // Missed: make sure someone rings them back (once — not a new callback for every retry).
      if (!e.answered && r.rows[0].inserted) {
        const open = await client.query(
          `SELECT id FROM support_callbacks WHERE status = 'pending' AND RIGHT(regexp_replace(phone_number, '\\D', '', 'g'), 10) = $1 LIMIT 1`,
          [digits]
        );
        if (open.rows[0]) {
          callbackId = open.rows[0].id;
        } else {
          const cb = await client.query(
            `INSERT INTO support_callbacks (party_type, driver_id, user_id, phone_number, reason, notes, priority, due_at, source_call_id)
             VALUES ($1,$2,$3,$4,'general','Missed call on the support line','medium',CURRENT_TIMESTAMP,$5) RETURNING id`,
            [person.party_type, person.driver_id, person.user_id, phone, callId]
          );
          callbackId = cb.rows[0].id;
        }
      }
      await client.query('COMMIT');
      return { callId, callbackId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  },

  async recordingUrl(id: string): Promise<string | null> {
    const r = await query(`SELECT recording_url FROM support_calls WHERE id = $1`, [id]);
    return (r.rows[0]?.recording_url as string) || null;
  },
};
