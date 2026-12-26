// src/modules/activity-log/activity.snapshots.ts
/**
 * Reads a record as it is right now, for the before/after of an admin action.
 * People tables use an explicit column list: passwords, reset tokens, wallet PINs, OTPs,
 * device tokens and live location are never read. `_label` is the record's readable name.
 */
import { query } from '../../shared/database';
import type { Snapshot } from './activity.util';

type Loader = (ids: string[]) => Promise<Map<string, Snapshot>>;

const byId = (rows: Snapshot[]) => new Map(rows.map((r) => [String(r.id), r]));

const sqlLoader =
  (sql: string): Loader =>
  async (ids) => {
    if (!ids.length) return new Map();
    const r = await query(sql, [ids]);
    return byId(r.rows);
  };

/** For plain config tables (no personal data): the whole row minus timestamps. */
const fromJsonRows =
  (table: string, label: string): Loader =>
  async (ids) => {
    if (!ids.length) return new Map();
    const r = await query(
      `SELECT (to_jsonb(t) - 'created_at' - 'updated_at') || jsonb_build_object('_label', ${label}) AS row
         FROM ${table} t WHERE t.id::text = ANY($1::text[])`,
      [ids]
    );
    return new Map(r.rows.map((x: { row: Snapshot }) => [String(x.row.id), x.row]));
  };

const DRIVER_NAME = `COALESCE(NULLIF(d.full_name, ''), NULLIF(TRIM(CONCAT(d.first_name, ' ', d.last_name)), ''), d.phone_number)`;
const RIDER_NAME = `COALESCE(NULLIF(u.full_name, ''), NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), u.phone_number)`;

export const SNAPSHOTS = {
  driver: sqlLoader(`
    SELECT d.id, d.first_name, d.last_name, d.full_name, d.phone_number, d.alternate_contact, d.email, d.gender,
           d.date_of_birth, d.address, d.language, d.status, d.status_reason, d.kyc_status, d.onboarding_status,
           d.subscription_eligibility, d.is_trip_verified, d.has_unpaid_penalty, d.t2d_id,
           CONCAT(${DRIVER_NAME}, CASE WHEN d.t2d_id IS NOT NULL THEN ' (' || d.t2d_id || ')' ELSE '' END) AS _label
      FROM drivers d WHERE d.id::text = ANY($1::text[])`),

  driver_document: sqlLoader(`
    SELECT doc.id, doc.driver_id, doc.document_type, doc.status, doc.rejection_reason, doc.remarks,
           doc.document_number, doc.expiry_date, doc.verified_at,
           CONCAT(REPLACE(INITCAP(REPLACE(doc.document_type, '_', ' ')), '  ', ' '), ' · ', ${DRIVER_NAME}) AS _label
      FROM driver_documents doc JOIN drivers d ON d.id = doc.driver_id
     WHERE doc.id::text = ANY($1::text[])`),

  rider: sqlLoader(`
    SELECT u.id, u.first_name, u.last_name, u.full_name, u.phone_number, u.alternate_contact, u.email, u.gender,
           u.date_of_birth, u.language, u.status, u.user_code, u.has_unpaid_penalty,
           CONCAT(${RIDER_NAME}, CASE WHEN u.user_code IS NOT NULL THEN ' (' || u.user_code || ')' ELSE '' END) AS _label
      FROM users u WHERE u.id::text = ANY($1::text[])`),

  role: sqlLoader(`
    SELECT r.id, r.name, r.description, r.role_type,
           COALESCE(array_agg(p.module || '.' || p.action ORDER BY p.module, p.action) FILTER (WHERE p.id IS NOT NULL), '{}') AS permissions,
           r.name AS _label
      FROM roles r
      LEFT JOIN role_permissions rp ON rp.role_id = r.id
      LEFT JOIN permissions p ON p.id = rp.permission_id
     WHERE r.id::text = ANY($1::text[])
     GROUP BY r.id`),

  admin: sqlLoader(`
    SELECT a.id, a.name, a.email, a.contact, a.role, a.role_id, r.name AS role_name, a.is_deleted,
           a.name AS _label
      FROM admin_users a LEFT JOIN roles r ON r.id = a.role_id
     WHERE a.id::text = ANY($1::text[])`),

  driving_test: sqlLoader(`
    SELECT s.id, s.driver_id, s.status, s.admin_decision, s.admin_notes, s.drive_score, s.auto_verdict, s.reviewed_at,
           CONCAT('Driving test · ', ${DRIVER_NAME}) AS _label
      FROM driving_test_sessions s JOIN drivers d ON d.id = s.driver_id
     WHERE s.id::text = ANY($1::text[])`),

  outreach_lead: sqlLoader(`
    SELECT r.id, r.driver_name, r.phone, r.mail, r.district, r.state, r.pincode, r.outreach_status,
           r.assigned_to, a.name AS assigned_name, r.next_follow_up_at, r.closed_reason, r.contact_attempts,
           r.driver_id, COALESCE(NULLIF(r.driver_name, ''), r.phone) AS _label
      FROM driver_reconciliation_rows r LEFT JOIN admin_users a ON a.id = r.assigned_to
     WHERE r.id::text = ANY($1::text[])`),

  // Never t.*: the trip row holds the rider's start OTP.
  trip: sqlLoader(`
    SELECT t.trip_id AS id, t.trip_code, t.trip_status::text AS trip_status, t.driver_id,
           ${DRIVER_NAME} AS driver_name, t.user_id, ${RIDER_NAME} AS rider_name,
           t.total_fare::float AS total_fare, t.payment_status::text AS payment_status,
           t.cancel_reason::text AS cancel_reason, t.cancel_by::text AS cancel_by,
           COALESCE(t.trip_code, t.trip_id::text) AS _label
      FROM trips t LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN users u ON u.id = t.user_id
     WHERE t.trip_id::text = ANY($1::text[])`),

  ride_pricing: fromJsonRows('ride_pricing_configs', `COALESCE(t.name, 'v' || t.version)`),
  price_matrix: fromJsonRows('pricing_combinations', `CONCAT(t.tier, ' · ', t.type, ' · ', t.duration)`),
  package: fromJsonRows('packages', 't.package_name'),
  hotspot: fromJsonRows('hotspots', 't.hotspot_name'),
  tax: fromJsonRows('taxes', 't.tax_name'),
  recharge_plan: fromJsonRows('recharge_plans', 't.plan_name'),
  coupon: fromJsonRows('coupons', 't.code'),
  promo: fromJsonRows('promos', 't.code'),
} satisfies Record<string, Loader>;

export type SnapshotKind = keyof typeof SNAPSHOTS;

/** Loads snapshots, or an empty map if the read fails (the action itself must never fail because of the log). */
export async function loadSnapshots(kind: SnapshotKind, ids: string[]): Promise<Map<string, Snapshot>> {
  const clean = Array.from(new Set(ids.filter((v) => typeof v === 'string' && v.trim()).map(String)));
  if (!clean.length) return new Map();
  return SNAPSHOTS[kind](clean);
}
