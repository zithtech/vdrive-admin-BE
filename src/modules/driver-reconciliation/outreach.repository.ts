// src/modules/driver-reconciliation/outreach.repository.ts
/**
 * Driver outreach leads (rows of driver_reconciliation_rows) as admins work them:
 * outreach status, owner, follow-ups, contact attempts and a timeline (driver_outreach_events).
 * Every write that changes a lead also writes its timeline entry, in the same transaction.
 */
import { pool, query } from '../../shared/database';
import {
  OPEN_STATUSES,
  ONBOARDED_STEPS,
  type ContactChannel,
  type OutreachStatus,
  type StatusRequest,
  isOnboarded,
  isValidPhone,
  normalizePhone,
  outcomeError,
  planStatusChange,
  EMAIL_RE,
} from './outreach.rules';

type Row = Record<string, any>;
export interface Db {
  query: (text: string, params?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }>;
}

export class OutreachError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>
  ) {
    super(message);
  }
}

const ONBOARDED_SQL = `(COALESCE(r.has_account, false) AND (COALESCE(r.is_onboarded, false) OR UPPER(COALESCE(r.onboarding_status, '')) IN (${ONBOARDED_STEPS.map((s) => `'${s}'`).join(', ')})))`;
const STAGE_SQL = `CASE WHEN NOT COALESCE(r.has_account, false) THEN 'not_registered' WHEN ${ONBOARDED_SQL} THEN 'onboarded' ELSE 'in_progress' END`;
const OPEN_SQL = `r.outreach_status IN (${OPEN_STATUSES.map((s) => `'${s}'`).join(', ')})`;
/** The end of today in India: "due" means due before then. */
const END_OF_TODAY = `((date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata')`;

const LEAD_COLUMNS = `
  r.id, r.upload_id, r.driver_name, r.phone, r.mail, r.pincode, r.dob::text AS dob, r.area, r.street, r.address,
  r.district, r.state, r.country, r.status, r.onboarding_status, r.has_account, r.is_onboarded,
  r.whatsapp_sent, r.joined_date, r.created_at, r.updated_at,
  r.outreach_status, r.assigned_to, a.name AS assigned_name, r.next_follow_up_at, r.last_contacted_at,
  r.contact_attempts, r.closed_reason, r.status_changed_at, r.driver_id, d.t2d_id AS driver_code, r.source,
  ${STAGE_SQL} AS stage`;
const LEAD_FROM = `FROM driver_reconciliation_rows r
  LEFT JOIN admin_users a ON a.id = r.assigned_to
  LEFT JOIN drivers d ON d.id = r.driver_id`;

export const SORTS = {
  recent: 'r.updated_at DESC NULLS LAST, r.id DESC',
  follow_up: 'r.next_follow_up_at ASC NULLS LAST, r.id ASC',
  name: 'r.driver_name ASC NULLS LAST, r.id ASC',
  joined: 'r.joined_date DESC NULLS LAST, r.id DESC',
  attempts: 'r.contact_attempts DESC, r.id DESC',
} as const;

export interface LeadFilters {
  search?: string;
  statuses?: OutreachStatus[];
  stage?: 'not_registered' | 'in_progress' | 'onboarded';
  /** 'me', 'unassigned' or an admin id. */
  owner?: string;
  followUp?: 'due' | 'overdue' | 'upcoming' | 'none';
  states?: string[];
  joinedFrom?: string;
  joinedTo?: string;
  uploadId?: number;
  sort?: keyof typeof SORTS;
  limit: number;
  offset: number;
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function buildWhere(f: LeadFilters, adminId: string, opts: { withStatus: boolean }) {
  const conds: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };

  if (f.search) {
    const x = p(`%${likeEscape(f.search)}%`);
    conds.push(`(r.driver_name ILIKE ${x} OR r.phone ILIKE ${x} OR r.mail ILIKE ${x} OR d.t2d_id ILIKE ${x})`);
  }
  if (opts.withStatus && f.statuses?.length) conds.push(`r.outreach_status = ANY(${p(f.statuses)}::text[])`);
  if (f.stage) conds.push(`${STAGE_SQL} = ${p(f.stage)}`);
  if (f.owner === 'me') conds.push(`r.assigned_to = ${p(adminId)}::uuid`);
  else if (f.owner === 'unassigned') conds.push('r.assigned_to IS NULL');
  else if (f.owner) conds.push(`r.assigned_to = ${p(f.owner)}::uuid`);
  if (f.followUp === 'due') conds.push(`r.next_follow_up_at < ${END_OF_TODAY} AND ${OPEN_SQL}`);
  else if (f.followUp === 'overdue') conds.push(`r.next_follow_up_at < NOW() AND ${OPEN_SQL}`);
  else if (f.followUp === 'upcoming') conds.push(`r.next_follow_up_at >= ${END_OF_TODAY} AND ${OPEN_SQL}`);
  else if (f.followUp === 'none') conds.push(`r.next_follow_up_at IS NULL AND ${OPEN_SQL}`);
  if (f.states?.length) conds.push(`r.state = ANY(${p(f.states)}::text[])`);
  if (f.joinedFrom) conds.push(`r.joined_date >= ((${p(f.joinedFrom)}::date)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
  if (f.joinedTo) conds.push(`r.joined_date < (((${p(f.joinedTo)}::date) + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`);
  if (f.uploadId) conds.push(`r.upload_id = ${p(f.uploadId)}`);

  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', params };
}

async function tx<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client as unknown as Db);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

interface EventInput {
  kind: string;
  outcome?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  body?: string | null;
  meta?: Record<string, unknown> | null;
}

async function addEvent(db: Db, leadId: number, adminId: string | null, e: EventInput) {
  await db.query(
    `INSERT INTO driver_outreach_events (lead_id, admin_id, admin_name, kind, outcome, from_status, to_status, body, meta)
     VALUES ($1, $2::uuid, (SELECT name FROM admin_users WHERE id = $2::uuid), $3, $4, $5, $6, $7, $8)`,
    [
      leadId,
      adminId,
      e.kind,
      e.outcome ?? null,
      e.fromStatus ?? null,
      e.toStatus ?? null,
      e.body?.trim() || null,
      e.meta ? JSON.stringify(e.meta) : null,
    ]
  );
}

async function lockLead(db: Db, id: number): Promise<Row> {
  const r = await db.query('SELECT r.*, r.dob::text AS dob_text FROM driver_reconciliation_rows r WHERE r.id = $1 FOR UPDATE', [id]);
  if (!r.rows.length) throw new OutreachError(404, 'Lead not found');
  return r.rows[0];
}

const stateOf = (lead: Row) => ({
  status: lead.outreach_status as OutreachStatus,
  nextFollowUpAt: lead.next_follow_up_at ? new Date(lead.next_follow_up_at) : null,
  closedReason: lead.closed_reason ?? null,
});

interface DriverMatch {
  id: string;
  status: string | null;
  onboarding_status: string | null;
  created_at: Date | null;
  has_profile: boolean;
}

async function findDriverByPhone(db: Db, phone: string): Promise<DriverMatch | null> {
  const r = await db.query(
    `SELECT d.id, d.status::text AS status, d.onboarding_status::text AS onboarding_status, d.created_at,
            EXISTS (SELECT 1 FROM driver_profiles dp WHERE dp.driver_id = d.id) AS has_profile
       FROM drivers d
      WHERE d.phone_number = $1 AND COALESCE(d.is_deleted, false) = false
      ORDER BY d.created_at DESC
      LIMIT 1`,
    [phone]
  );
  return (r.rows[0] as DriverMatch) ?? null;
}

/**
 * Copies the driver account's signup progress onto the lead, and closes it as Onboarded once signup
 * is finished. Returns what changed (for the caller's message).
 */
async function applyDriverMatch(db: Db, lead: Row, match: DriverMatch, adminId: string | null) {
  const onboarded = isOnboarded(match);
  const wasLinked = Boolean(lead.has_account);
  const stepChanged = String(lead.onboarding_status || '') !== String(match.onboarding_status || '');
  const convert = onboarded && lead.outreach_status !== 'converted';

  await db.query(
    `UPDATE driver_reconciliation_rows
        SET has_account = true, is_onboarded = $2, onboarding_status = $3, status = COALESCE($4, status),
            driver_id = $5, joined_date = COALESCE(joined_date, $6), match_confidence = GREATEST(match_confidence, 1),
            outreach_status = CASE WHEN $7 THEN 'converted' ELSE outreach_status END,
            next_follow_up_at = CASE WHEN $7 THEN NULL ELSE next_follow_up_at END,
            closed_reason = CASE WHEN $7 THEN NULL ELSE closed_reason END,
            status_changed_at = CASE WHEN $7 THEN NOW() ELSE status_changed_at END,
            updated_at = NOW()
      WHERE id = $1`,
    [lead.id, match.has_profile, match.onboarding_status, match.status, match.id, match.created_at, convert]
  );

  if (!wasLinked || stepChanged) {
    await addEvent(db, lead.id, adminId, {
      kind: 'signup',
      body: wasLinked ? 'Signup moved on' : 'Driver account found',
      meta: { driverId: match.id, from: wasLinked ? lead.onboarding_status : null, to: match.onboarding_status },
    });
  }
  if (convert) {
    await addEvent(db, lead.id, adminId, {
      kind: 'status',
      fromStatus: lead.outreach_status,
      toStatus: 'converted',
      body: 'Driver finished signup',
    });
  }
  return { linked: !wasLinked, stepChanged, converted: convert };
}

export interface LeadInput {
  driver_name?: string | null;
  phone?: string | null;
  mail?: string | null;
  pincode?: string | null;
  dob?: string | null;
  area?: string | null;
  street?: string | null;
  address?: string | null;
  district?: string | null;
  state?: string | null;
  country?: string | null;
}
const EDITABLE: (keyof LeadInput)[] = ['driver_name', 'phone', 'mail', 'pincode', 'dob', 'area', 'street', 'address', 'district', 'state', 'country'];

const blankToNull = (v: unknown) => (typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() || null : (v ?? null));

/** Checked here so the admin gets a sentence, not a constraint name. */
function cleanInput(input: LeadInput): LeadInput {
  const out: LeadInput = {};
  for (const k of EDITABLE) if (k in input) (out as Row)[k] = blankToNull(input[k]);
  if ('phone' in out) {
    const phone = normalizePhone(out.phone);
    if (!phone || !isValidPhone(phone)) throw new OutreachError(400, 'Enter a valid phone number (10 digits)');
    out.phone = phone;
  }
  if (out.mail) {
    out.mail = out.mail.toLowerCase();
    if (!EMAIL_RE.test(out.mail)) throw new OutreachError(400, 'Enter a valid e-mail address');
  }
  if (out.pincode && !/^\d{6}$/.test(out.pincode)) throw new OutreachError(400, 'Pincode must be 6 digits');
  return out;
}

async function assertUnique(db: Db, field: 'phone' | 'mail', value: string, exceptId?: number) {
  const r = await db.query(
    `SELECT id, driver_name FROM driver_reconciliation_rows WHERE ${field === 'phone' ? 'phone = $1' : 'LOWER(mail) = LOWER($1)'} AND ($2::int IS NULL OR id <> $2) LIMIT 1`,
    [value, exceptId ?? null]
  );
  if (r.rows.length) {
    const who = r.rows[0].driver_name ? ` (${r.rows[0].driver_name})` : '';
    throw new OutreachError(409, `Another lead${who} already has this ${field === 'phone' ? 'phone number' : 'e-mail'}`, {
      existingId: r.rows[0].id,
    });
  }
}

async function assertAdmin(db: Db, adminId: string) {
  const r = await db.query('SELECT id FROM admin_users WHERE id = $1::uuid AND COALESCE(is_deleted, false) = false', [adminId]);
  if (!r.rows.length) throw new OutreachError(400, 'That admin does not exist');
}

const toDate = (v: unknown): Date | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new OutreachError(400, 'Invalid follow-up time');
  return d;
};

export interface StatusInput {
  status: OutreachStatus;
  followUpAt?: string | null;
  reason?: string | null;
  note?: string | null;
}

export interface ContactInput {
  channel: ContactChannel;
  outcome: string;
  note?: string | null;
  status?: OutreachStatus | null;
  followUpAt?: string | null;
  reason?: string | null;
}

/** Writes the status / follow-up part of a change, and its timeline entry. */
async function applyStatus(db: Db, lead: Row, req: StatusRequest, adminId: string, note: string | null | undefined, allowNoop: boolean) {
  const planned = planStatusChange(stateOf(lead), req, { allowNoop });
  if ('error' in planned) throw new OutreachError(400, planned.error);
  const { plan } = planned;
  if (!plan.statusChanged && !plan.followUpChanged && plan.closedReason === (lead.closed_reason ?? null)) return plan;

  await db.query(
    `UPDATE driver_reconciliation_rows
        SET outreach_status = $2, next_follow_up_at = $3, closed_reason = $4,
            status_changed_at = CASE WHEN $5 THEN NOW() ELSE status_changed_at END, updated_at = NOW()
      WHERE id = $1`,
    [lead.id, plan.status, plan.nextFollowUpAt, plan.closedReason, plan.statusChanged]
  );
  if (plan.statusChanged || plan.closedReason !== (lead.closed_reason ?? null)) {
    await addEvent(db, lead.id, adminId, {
      kind: 'status',
      fromStatus: lead.outreach_status,
      toStatus: plan.status,
      body: note,
      meta: {
        ...(plan.closedReason ? { reason: plan.closedReason } : {}),
        ...(plan.nextFollowUpAt ? { followUpAt: plan.nextFollowUpAt.toISOString() } : {}),
      },
    });
  } else {
    await addEvent(db, lead.id, adminId, {
      kind: 'follow_up',
      body: note,
      meta: { from: lead.next_follow_up_at ? new Date(lead.next_follow_up_at).toISOString() : null, to: plan.nextFollowUpAt?.toISOString() ?? null },
    });
  }
  return plan;
}

export const OutreachRepository = {
  async list(f: LeadFilters, adminId: string) {
    const filtered = buildWhere(f, adminId, { withStatus: true });
    const sort = SORTS[f.sort ?? 'recent'] ?? SORTS.recent;
    const limitAt = filtered.params.length + 1;

    const [rows, total, byStatus] = await Promise.all([
      query(`SELECT ${LEAD_COLUMNS} ${LEAD_FROM} ${filtered.where} ORDER BY ${sort} LIMIT $${limitAt} OFFSET $${limitAt + 1}`, [
        ...filtered.params,
        f.limit,
        f.offset,
      ]),
      query(`SELECT COUNT(*)::int AS n ${LEAD_FROM} ${filtered.where}`, filtered.params),
      // Tab counts: every filter except the status itself.
      (() => {
        const w = buildWhere(f, adminId, { withStatus: false });
        return query(`SELECT r.outreach_status AS status, COUNT(*)::int AS n ${LEAD_FROM} ${w.where} GROUP BY 1`, w.params);
      })(),
    ]);

    const counts: Record<string, number> = {};
    for (const r of byStatus.rows) counts[r.status] = r.n;
    return { leads: rows.rows, total: total.rows[0]?.n ?? 0, counts };
  },

  async summary(adminId: string) {
    const r = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE ${STAGE_SQL} = 'not_registered')::int AS not_registered,
              COUNT(*) FILTER (WHERE ${STAGE_SQL} = 'in_progress')::int AS in_progress,
              COUNT(*) FILTER (WHERE ${STAGE_SQL} = 'onboarded')::int AS onboarded,
              COUNT(*) FILTER (WHERE ${OPEN_SQL})::int AS open,
              COUNT(*) FILTER (WHERE ${OPEN_SQL} AND r.next_follow_up_at < ${END_OF_TODAY})::int AS due,
              COUNT(*) FILTER (WHERE ${OPEN_SQL} AND r.next_follow_up_at < NOW())::int AS overdue,
              COUNT(*) FILTER (WHERE ${OPEN_SQL} AND r.assigned_to = $1::uuid)::int AS mine_open,
              COUNT(*) FILTER (WHERE ${OPEN_SQL} AND r.assigned_to = $1::uuid AND r.next_follow_up_at < ${END_OF_TODAY})::int AS mine_due,
              COUNT(*) FILTER (WHERE ${OPEN_SQL} AND r.assigned_to IS NULL)::int AS unassigned_open,
              COUNT(*) FILTER (WHERE r.last_contacted_at >= ${END_OF_TODAY} - INTERVAL '1 day')::int AS contacted_today,
              MAX(r.updated_at) AS last_updated_at
         FROM driver_reconciliation_rows r`,
      [adminId]
    );
    return r.rows[0];
  },

  async meta() {
    const [states, admins] = await Promise.all([
      query(`SELECT DISTINCT state FROM driver_reconciliation_rows WHERE NULLIF(TRIM(state), '') IS NOT NULL ORDER BY 1`),
      query(`SELECT id, name FROM admin_users WHERE COALESCE(is_deleted, false) = false ORDER BY name`),
    ]);
    return { states: states.rows.map((r) => r.state), admins: admins.rows };
  },

  async findLead(id: number, db: Db = { query }) {
    const r = await db.query(`SELECT ${LEAD_COLUMNS} ${LEAD_FROM} WHERE r.id = $1`, [id]);
    return r.rows[0] ?? null;
  },

  async detail(id: number) {
    const lead = await this.findLead(id);
    if (!lead) return null;
    const [events, driver, upload] = await Promise.all([
      query(
        `SELECT id, kind, outcome, from_status, to_status, body, meta, admin_id, admin_name, created_at
           FROM driver_outreach_events WHERE lead_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200`,
        [id]
      ),
      lead.driver_id
        ? query(
            `SELECT d.id, d.t2d_id, COALESCE(NULLIF(d.full_name, ''), NULLIF(TRIM(CONCAT(d.first_name, ' ', d.last_name)), '')) AS name,
                    d.phone_number, d.status::text AS status, d.onboarding_status::text AS onboarding_status,
                    d.kyc_status::text AS kyc_status, d.created_at
               FROM drivers d WHERE d.id = $1`,
            [lead.driver_id]
          )
        : Promise.resolve({ rows: [] as Row[] }),
      lead.upload_id
        ? query('SELECT id, filename, created_at FROM driver_reconciliation_uploads WHERE id = $1', [lead.upload_id])
        : Promise.resolve({ rows: [] as Row[] }),
    ]);
    return { lead, events: events.rows, driver: driver.rows[0] ?? null, upload: upload.rows[0] ?? null };
  },

  async create(input: LeadInput & { assign_to_me?: boolean }, adminId: string) {
    const data = cleanInput({ ...input, phone: input.phone ?? '' });
    return tx(async (db) => {
      await assertUnique(db, 'phone', data.phone as string);
      if (data.mail) await assertUnique(db, 'mail', data.mail);
      const r = await db.query(
        `INSERT INTO driver_reconciliation_rows
           (upload_id, source, driver_name, phone, mail, pincode, dob, area, street, address, district, state, country,
            status, outreach_status, assigned_to, has_account, is_onboarded, match_confidence, onboarding_status)
         VALUES (NULL, 'manual', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, 'India'),
                 'pending', 'new', $12::uuid, false, false, 0, 'NOT_REGISTERED')
         RETURNING *`,
        [
          data.driver_name ?? null,
          data.phone,
          data.mail ?? null,
          data.pincode ?? null,
          data.dob ?? null,
          data.area ?? null,
          data.street ?? null,
          data.address ?? null,
          data.district ?? null,
          data.state ?? null,
          data.country ?? null,
          input.assign_to_me ? adminId : null,
        ]
      );
      const lead = r.rows[0];
      await addEvent(db, lead.id, adminId, { kind: 'created', body: 'Added by hand' });
      const match = await findDriverByPhone(db, lead.phone);
      if (match) await applyDriverMatch(db, lead, match, adminId);
      return this.findLead(lead.id, db);
    });
  },

  async update(id: number, input: LeadInput, adminId: string) {
    const data = cleanInput(input);
    return tx(async (db) => {
      const lead = await lockLead(db, id);
      const changed = (Object.keys(data) as (keyof LeadInput)[]).filter((k) => {
        const before = k === 'dob' ? lead.dob_text : lead[k];
        return String(before ?? '') !== String(data[k] ?? '');
      });
      if (!changed.length) throw new OutreachError(400, 'Nothing to change');
      if (changed.includes('phone')) {
        if (lead.has_account || lead.driver_id) {
          throw new OutreachError(409, "This lead is linked to a driver account. Change the phone number on the driver's profile instead.");
        }
        await assertUnique(db, 'phone', data.phone as string, id);
      }
      if (changed.includes('mail') && data.mail) await assertUnique(db, 'mail', data.mail, id);

      const sets = changed.map((k, i) => `${k} = $${i + 2}`);
      await db.query(`UPDATE driver_reconciliation_rows SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, [
        id,
        ...changed.map((k) => data[k] ?? null),
      ]);
      await addEvent(db, id, adminId, { kind: 'edited', meta: { fields: changed } });

      if (changed.includes('phone')) {
        const match = await findDriverByPhone(db, data.phone as string);
        if (match) await applyDriverMatch(db, { ...lead, phone: data.phone }, match, adminId);
      }
      return this.findLead(id, db);
    });
  },

  async changeStatus(id: number, input: StatusInput, adminId: string) {
    return tx(async (db) => {
      const lead = await lockLead(db, id);
      await applyStatus(
        db,
        lead,
        { status: input.status, followUpAt: toDate(input.followUpAt), reason: input.reason ?? undefined },
        adminId,
        input.note,
        false
      );
      return this.findLead(id, db);
    });
  },

  async logContact(id: number, input: ContactInput, adminId: string) {
    const bad = outcomeError(input.channel, input.outcome);
    if (bad) throw new OutreachError(400, bad);
    return tx(async (db) => {
      const lead = await lockLead(db, id);
      const followUpAt = toDate(input.followUpAt);
      // Check the status move first, so a refused move doesn't leave a half-logged call.
      const wantsChange = Boolean(input.status) || followUpAt !== undefined;
      if (wantsChange) {
        const planned = planStatusChange(
          stateOf(lead),
          { status: input.status || lead.outreach_status, followUpAt, reason: input.reason ?? undefined },
          { allowNoop: true }
        );
        if ('error' in planned) throw new OutreachError(400, planned.error);
      }

      await db.query(
        `UPDATE driver_reconciliation_rows
            SET contact_attempts = contact_attempts + 1, last_contacted_at = NOW(),
                whatsapp_sent = whatsapp_sent OR $2, updated_at = NOW()
          WHERE id = $1`,
        [id, input.channel === 'whatsapp']
      );
      await addEvent(db, id, adminId, { kind: input.channel, outcome: input.outcome, body: input.note });
      if (wantsChange) {
        await applyStatus(
          db,
          lead,
          { status: input.status || lead.outreach_status, followUpAt, reason: input.reason ?? undefined },
          adminId,
          null,
          true
        );
      }
      return this.findLead(id, db);
    });
  },

  async addNote(id: number, body: string, adminId: string) {
    return tx(async (db) => {
      await lockLead(db, id);
      await db.query('UPDATE driver_reconciliation_rows SET updated_at = NOW() WHERE id = $1', [id]);
      await addEvent(db, id, adminId, { kind: 'note', body });
      return this.findLead(id, db);
    });
  },

  async assign(id: number, to: string | null, adminId: string) {
    return tx(async (db) => {
      const lead = await lockLead(db, id);
      if (to) await assertAdmin(db, to);
      if ((lead.assigned_to ?? null) === to) throw new OutreachError(400, to ? 'Already assigned to that admin' : 'The lead has no owner');
      await db.query('UPDATE driver_reconciliation_rows SET assigned_to = $2::uuid, updated_at = NOW() WHERE id = $1', [id, to]);
      const names = await db.query('SELECT id, name FROM admin_users WHERE id = ANY($1::uuid[])', [
        [lead.assigned_to, to].filter(Boolean),
      ]);
      const nameOf = (x: string | null) => names.rows.find((r) => r.id === x)?.name ?? null;
      await addEvent(db, id, adminId, {
        kind: 'assignment',
        meta: { from: lead.assigned_to ?? null, fromName: nameOf(lead.assigned_to), to, toName: nameOf(to) },
      });
      return this.findLead(id, db);
    });
  },

  /** Looks the lead's phone up in drivers again, e.g. right after onboarding them. */
  async refreshSignup(id: number, adminId: string) {
    return tx(async (db) => {
      const lead = await lockLead(db, id);
      if (!lead.phone) throw new OutreachError(400, 'This lead has no phone number to match');
      const match = await findDriverByPhone(db, lead.phone);
      const result = match ? await applyDriverMatch(db, lead, match, adminId) : { linked: false, stepChanged: false, converted: false };
      return { lead: await this.findLead(id, db), found: Boolean(match), ...result };
    });
  },

  async remove(id: number) {
    const r = await query('DELETE FROM driver_reconciliation_rows WHERE id = $1 RETURNING id', [id]);
    if (!r.rowCount) throw new OutreachError(404, 'Lead not found');
  },

  /**
   * Bulk actions run lead by lead (each in its own transaction), so one refused lead doesn't undo the
   * others; the response says which ones changed.
   */
  async bulk(
    ids: number[],
    action: { kind: 'status'; input: StatusInput } | { kind: 'assign'; to: string | null } | { kind: 'whatsapp_sent' } | { kind: 'delete' },
    adminId: string
  ) {
    const results: { id: string; ok: boolean; error?: string }[] = [];
    for (const id of ids) {
      try {
        if (action.kind === 'status') await this.changeStatus(id, action.input, adminId);
        else if (action.kind === 'assign') await this.assign(id, action.to, adminId);
        else if (action.kind === 'whatsapp_sent') await this.logContact(id, { channel: 'whatsapp', outcome: 'message_sent', note: 'Bulk WhatsApp' }, adminId);
        else await this.remove(id);
        results.push({ id: String(id), ok: true });
      } catch (err) {
        if (!(err instanceof OutreachError)) throw err;
        results.push({ id: String(id), ok: false, error: err.message });
      }
    }
    return results;
  },

  /** After an import or a sync: link leads and close the ones whose driver finished signup. */
  async markConverted(adminId: string | null, db: Db = { query }) {
    const r = await db.query(
      `WITH o AS (
         SELECT r.id, r.outreach_status AS old FROM driver_reconciliation_rows r
          WHERE r.outreach_status <> 'converted' AND ${ONBOARDED_SQL}
          FOR UPDATE OF r
       ), u AS (
         UPDATE driver_reconciliation_rows r
            SET outreach_status = 'converted', next_follow_up_at = NULL, closed_reason = NULL, status_changed_at = NOW()
           FROM o WHERE r.id = o.id
         RETURNING r.id, o.old
       )
       INSERT INTO driver_outreach_events (lead_id, admin_id, admin_name, kind, from_status, to_status, body)
       SELECT u.id, $1::uuid, (SELECT name FROM admin_users WHERE id = $1::uuid), 'status', u.old, 'converted', 'Driver finished signup'
         FROM u`,
      [adminId]
    );
    return r.rowCount ?? 0;
  },
};

