// src/modules/activity-log/activity.catalog.ts
/**
 * What each admin route means in the activity log. Paths are relative to /api.
 *
 * A route without a rule is still recorded, with a generic action (e.g. TAXES_UPDATED); a rule
 * adds a readable action, the record it touched, and a before/after snapshot of that record.
 * Rules with `skip` are reads that happen to use POST (search, preview, OCR, ...).
 * Finance is not here: the booking API writes those rows itself, inside the money transaction.
 */
import type { SnapshotKind } from './activity.snapshots';
import { compilePath, type CompiledPath, type Snapshot } from './activity.util';

export type Method = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RuleContext {
  params: Record<string, string>;
  /** The request body (not redacted: only used to pick an action, never stored from here). */
  body: Record<string, unknown>;
  /** The JSON the route answered with, if any. */
  response: Record<string, unknown> | null;
  before: Snapshot | null;
  after: Snapshot | null;
}

export interface Rule {
  method: Method;
  path: string;
  skip?: boolean;
  module?: string;
  action?: string | ((c: RuleContext) => string);
  entity?: string;
  snapshot?: SnapshotKind;
  /** Which record the route acts on. Default: the first path param. */
  id?: (c: Pick<RuleContext, 'params' | 'body'>) => string | undefined;
  /** The record is created by the route: take its id from the response (`data.id`). */
  creates?: boolean;
  /** One row per record for bulk routes. `ok` narrows to the records that actually changed. */
  bulk?: { ids: (body: Record<string, unknown>) => string[]; ok?: (response: Record<string, unknown> | null) => string[] | null };
  /** Shown after the summary, e.g. "+3 −1 permissions" or "₹500 credit". */
  detail?: (c: RuleContext) => string | undefined;
  reason?: (body: Record<string, unknown>) => string | undefined;
  /** Don't keep the request body (it is the secret itself, e.g. a new password). */
  dropBody?: boolean;
}

export interface CompiledRule extends Rule {
  compiled: CompiledPath;
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const reasonFrom = (b: Record<string, unknown>) =>
  str(b.reason) || str(b.status_reason) || str(b.remarks) || str(b.notes) || str(b.admin_notes) || str(b.cancel_reason);
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** ids from `data.results: [{ id|driverId|riderId, ok }]` that succeeded. */
const okResults = (response: Record<string, unknown> | null) => {
  const results = (response?.data as { results?: unknown } | undefined)?.results;
  if (!Array.isArray(results)) return null;
  return results
    .filter((r) => r && (r as { ok?: boolean }).ok !== false)
    .map((r) => String((r as Record<string, unknown>).id ?? (r as Record<string, unknown>).driverId ?? (r as Record<string, unknown>).riderId ?? ''))
    .filter(Boolean);
};

const leadIds = (b: Record<string, unknown>) => (Array.isArray(b.ids) ? b.ids.map(String) : []);
const BULK_LEAD_ACTION: Record<string, string> = {
  status: 'LEAD_STATUS_CHANGED',
  assign: 'LEAD_ASSIGNED',
  whatsapp_sent: 'LEAD_WHATSAPP_SENT',
};

const STATUS_VERB: Record<string, string> = {
  active: 'ACTIVATED',
  blocked: 'BLOCKED',
  suspended: 'SUSPENDED',
  inactive: 'DEACTIVATED',
  pending_verification: 'SET_PENDING',
};
/** DRIVER_BLOCKED, RIDER_ACTIVATED, ... from the new status (or the snapshot when the body lacks it). */
const statusAction = (prefix: string, fallback: string) => (c: RuleContext) => {
  const status = String(c.body.status ?? c.after?.status ?? '').toLowerCase();
  const verb = STATUS_VERB[status];
  if (!verb) return fallback;
  if (verb === 'ACTIVATED' && ['blocked', 'suspended'].includes(String(c.before?.status))) return `${prefix}_REINSTATED`;
  return `${prefix}_${verb}`;
};

const driverUpdate = (c: RuleContext) => {
  if (c.body.status !== undefined) return statusAction('DRIVER', 'DRIVER_UPDATED')(c);
  return 'DRIVER_UPDATED';
};

const permissionDelta = (c: RuleContext) => {
  const b = new Set((c.before?.permissions as string[]) || []);
  const a = new Set((c.after?.permissions as string[]) || []);
  const added = [...a].filter((p) => !b.has(p)).length;
  const removed = [...b].filter((p) => !a.has(p)).length;
  if (!added && !removed) return 'no changes';
  return [added && `+${added}`, removed && `−${removed}`].filter(Boolean).join(' ') + ' permissions';
};

const decision = (prefix: string, field: string, map: Record<string, string>) => (c: RuleContext) =>
  `${prefix}_${map[String(c.body[field] ?? '').toUpperCase()] || 'DECIDED'}`;

const money = (c: RuleContext) => {
  const amount = Number(c.body.amount);
  const type = str(c.body.adjustment_type) || str(c.body.type) || str(c.body.direction);
  if (!Number.isFinite(amount)) return type;
  return `₹${amount.toLocaleString('en-IN')}${type ? ` ${type.toLowerCase()}` : ''}`;
};

const RULES: Rule[] = [
  // ── Reads that use POST ───────────────────────────────────────────
  { method: 'POST', path: '/drivers/search', skip: true },
  { method: 'POST', path: '/drivers/available-for-assignment', skip: true },
  { method: 'POST', path: '/drivers/documents/:document_id/ocr', skip: true },
  { method: 'POST', path: '/ride-pricing/preview', skip: true },
  { method: 'POST', path: '/generate-presigned-url', skip: true },
  { method: 'POST', path: '/generate-presigned-url/:any', skip: true },
  { method: 'POST', path: '/kyc/video/token/renew/:sessionId', skip: true },
  { method: 'POST', path: '/kyc/video/prompt/:sessionId', skip: true },
  { method: 'POST', path: '/support-management/inbox/:side/:id/read', skip: true },

  // ── Drivers: approvals, blocks, edits ─────────────────────────────
  { method: 'PATCH', path: '/drivers/:id', module: 'drivers', entity: 'driver', snapshot: 'driver', action: driverUpdate, reason: reasonFrom },
  {
    method: 'POST', path: '/drivers/bulk/status', module: 'drivers', entity: 'driver', snapshot: 'driver',
    action: statusAction('DRIVER', 'DRIVER_STATUS_CHANGED'), reason: reasonFrom,
    bulk: { ids: (b) => ids(b.driverIds), ok: okResults },
  },
  {
    method: 'POST', path: '/drivers/admin-verify/:id', module: 'drivers', entity: 'driver', snapshot: 'driver',
    action: (c) => (String(c.body.kyc_status || 'verified') === 'verified' ? 'DRIVER_APPROVED' : 'DRIVER_KYC_REJECTED'),
    reason: reasonFrom,
  },
  {
    method: 'PATCH', path: '/drivers/documents/verify/:document_id', module: 'drivers', entity: 'driver_document', snapshot: 'driver_document',
    action: (c) => {
      const s = String(c.body.status || '').toLowerCase();
      return s === 'verified' || s === 'approved' ? 'DOCUMENT_APPROVED' : s === 'rejected' ? 'DOCUMENT_REJECTED' : 'DOCUMENT_STATUS_CHANGED';
    },
    reason: reasonFrom,
  },
  { method: 'PATCH', path: '/drivers/documents/bulk-verify/:id', module: 'drivers', entity: 'driver', snapshot: 'driver', action: 'DRIVER_DOCUMENTS_APPROVED' },
  {
    method: 'PATCH', path: '/drivers/:id/documents/:documentId/expiry', module: 'drivers', entity: 'driver_document', snapshot: 'driver_document',
    id: (c) => c.params.documentId, action: 'DOCUMENT_EXPIRY_SET',
  },
  { method: 'POST', path: '/drivers/:id/force-offline', module: 'drivers', entity: 'driver', snapshot: 'driver', action: 'DRIVER_FORCED_OFFLINE', reason: reasonFrom },
  { method: 'POST', path: '/drivers/:id/notes', module: 'drivers', entity: 'driver', snapshot: 'driver', action: 'DRIVER_NOTE_ADDED' },
  { method: 'DELETE', path: '/drivers/:id/notes/:noteId', module: 'drivers', entity: 'driver', snapshot: 'driver', action: 'DRIVER_NOTE_DELETED' },
  { method: 'POST', path: '/drivers', module: 'drivers', entity: 'driver', snapshot: 'driver', creates: true, action: 'DRIVER_CREATED' },
  {
    method: 'POST', path: '/admin/driving-tests/admin/sessions/:id/decision', module: 'drivers', entity: 'driving_test', snapshot: 'driving_test',
    action: decision('DRIVING_TEST', 'decision', { APPROVED: 'APPROVED', REJECTED: 'REJECTED', RETEST_REQUESTED: 'RETEST_REQUESTED' }), reason: reasonFrom,
  },
  {
    method: 'POST', path: '/driving-tests/sessions/:id/decision', module: 'drivers', entity: 'driving_test', snapshot: 'driving_test',
    action: decision('DRIVING_TEST', 'decision', { APPROVED: 'APPROVED', REJECTED: 'REJECTED', RETEST_REQUESTED: 'RETEST_REQUESTED' }), reason: reasonFrom,
  },
  {
    method: 'POST', path: '/admin/driving-tests/sessions/:id/decision', module: 'drivers', entity: 'driving_test', snapshot: 'driving_test',
    action: decision('DRIVING_TEST', 'decision', { APPROVED: 'APPROVED', REJECTED: 'REJECTED', RETEST_REQUESTED: 'RETEST_REQUESTED' }), reason: reasonFrom,
  },
  {
    method: 'POST', path: '/kyc/video/verdict/:sessionId', module: 'drivers', entity: 'kyc_session',
    action: decision('VIDEO_KYC', 'status', { APPROVED: 'APPROVED', REJECTED: 'REJECTED' }), reason: reasonFrom,
  },
  { method: 'POST', path: '/kyc/video/request/:driverId', module: 'drivers', entity: 'driver', snapshot: 'driver', action: 'VIDEO_KYC_REQUESTED' },
  { method: 'POST', path: '/kyc/video/schedule-appointment', module: 'drivers', entity: 'driver', snapshot: 'driver', id: (c) => str(c.body.driverId) || str(c.body.driver_id), action: 'VIDEO_KYC_SCHEDULED' },

  // ── Riders ────────────────────────────────────────────────────────
  { method: 'PATCH', path: '/users/riders/:id/status', module: 'customers', entity: 'rider', snapshot: 'rider', action: statusAction('RIDER', 'RIDER_STATUS_CHANGED'), reason: reasonFrom },
  {
    method: 'POST', path: '/users/riders/bulk/status', module: 'customers', entity: 'rider', snapshot: 'rider',
    action: statusAction('RIDER', 'RIDER_STATUS_CHANGED'), reason: reasonFrom,
    bulk: { ids: (b) => ids(b.riderIds), ok: okResults },
  },
  { method: 'PATCH', path: '/users/block/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_BLOCKED', reason: reasonFrom },
  { method: 'PATCH', path: '/users/unblock/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_REINSTATED', reason: reasonFrom },
  { method: 'PATCH', path: '/users/suspend/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_SUSPENDED', reason: reasonFrom },
  { method: 'PATCH', path: '/users/unsuspend/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_REINSTATED', reason: reasonFrom },
  { method: 'PATCH', path: '/users/disable/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_DEACTIVATED', reason: reasonFrom },
  { method: 'PATCH', path: '/users/enable/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_ACTIVATED', reason: reasonFrom },
  { method: 'POST', path: '/users/riders/:id/notes', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_NOTE_ADDED' },
  { method: 'DELETE', path: '/users/riders/:id/notes/:noteId', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_NOTE_DELETED' },
  { method: 'PATCH', path: '/users/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: (c) => (c.body.status !== undefined ? statusAction('RIDER', 'RIDER_UPDATED')(c) : 'RIDER_UPDATED'), reason: reasonFrom },
  { method: 'DELETE', path: '/users/:id', module: 'customers', entity: 'rider', snapshot: 'rider', action: 'RIDER_DELETED' },
  { method: 'POST', path: '/users', module: 'customers', entity: 'rider', snapshot: 'rider', creates: true, action: 'RIDER_CREATED' },

  // ── Roles and admins ──────────────────────────────────────────────
  { method: 'POST', path: '/roles', module: 'roles', entity: 'role', snapshot: 'role', creates: true, action: 'ROLE_CREATED' },
  { method: 'PUT', path: '/roles/:roleId/permissions', module: 'roles', entity: 'role', snapshot: 'role', action: 'ROLE_PERMISSIONS_CHANGED', detail: permissionDelta },
  { method: 'PATCH', path: '/roles/:roleId/type', module: 'roles', entity: 'role', snapshot: 'role', action: 'ROLE_TYPE_CHANGED' },
  { method: 'DELETE', path: '/roles/:roleId', module: 'roles', entity: 'role', snapshot: 'role', action: 'ROLE_DELETED' },
  { method: 'POST', path: '/admin-users', module: 'admins', entity: 'admin', snapshot: 'admin', creates: true, action: 'ADMIN_CREATED' },
  {
    method: 'PUT', path: '/admin-users/:id', module: 'admins', entity: 'admin', snapshot: 'admin',
    action: (c) => (c.before && c.after && (c.before.role_id !== c.after.role_id || c.before.role !== c.after.role) ? 'ADMIN_ROLE_CHANGED' : 'ADMIN_UPDATED'),
    detail: (c) => (c.before && c.after && c.before.role_name !== c.after.role_name ? `${c.before.role_name || c.before.role || '—'} → ${c.after.role_name || c.after.role || '—'}` : undefined),
  },
  { method: 'PUT', path: '/admin-users/:id/password', module: 'admins', entity: 'admin', snapshot: 'admin', action: 'ADMIN_PASSWORD_SET', dropBody: true },
  { method: 'DELETE', path: '/admin-users/:id', module: 'admins', entity: 'admin', snapshot: 'admin', action: 'ADMIN_DELETED' },

  // ── Pricing ───────────────────────────────────────────────────────
  { method: 'POST', path: '/ride-pricing', module: 'pricing', entity: 'ride_pricing', snapshot: 'ride_pricing', creates: true, action: 'RIDE_PRICING_CREATED' },
  { method: 'PATCH', path: '/ride-pricing/:id', module: 'pricing', entity: 'ride_pricing', snapshot: 'ride_pricing', action: 'RIDE_PRICING_UPDATED' },
  { method: 'DELETE', path: '/ride-pricing/:id', module: 'pricing', entity: 'ride_pricing', snapshot: 'ride_pricing', action: 'RIDE_PRICING_DELETED' },
  { method: 'POST', path: '/ride-pricing/:id/activate', module: 'pricing', entity: 'ride_pricing', snapshot: 'ride_pricing', action: 'RIDE_PRICING_ACTIVATED' },
  { method: 'POST', path: '/ride-pricing/:id/deactivate', module: 'pricing', entity: 'ride_pricing', snapshot: 'ride_pricing', action: 'RIDE_PRICING_DEACTIVATED' },
  { method: 'POST', path: '/ride-pricing/switch', module: 'pricing', entity: 'pricing_system', action: 'PRICING_SYSTEM_SWITCHED', id: () => undefined, detail: (c) => str(c.body.system) || str(c.body.mode) },
  { method: 'POST', path: '/pricing-combinations/create', module: 'pricing', entity: 'price_matrix', snapshot: 'price_matrix', creates: true, action: 'PRICE_MATRIX_ROW_CREATED' },
  { method: 'POST', path: '/pricing-combinations', module: 'pricing', entity: 'price_matrix', action: 'PRICE_MATRIX_SAVED', id: () => undefined },
  { method: 'POST', path: '/pricing-combinations/bulk-create', module: 'pricing', entity: 'price_matrix', action: 'PRICE_MATRIX_SAVED', id: () => undefined },
  { method: 'PATCH', path: '/pricing-combinations/update/:id', module: 'pricing', entity: 'price_matrix', snapshot: 'price_matrix', action: 'PRICE_MATRIX_ROW_UPDATED' },
  { method: 'DELETE', path: '/pricing-combinations/delete/:id', module: 'pricing', entity: 'price_matrix', snapshot: 'price_matrix', action: 'PRICE_MATRIX_ROW_DELETED' },
  { method: 'DELETE', path: '/pricing-combinations', module: 'pricing', entity: 'price_matrix', action: 'PRICE_MATRIX_CLEARED', id: () => undefined },
  { method: 'POST', path: '/pricing-fare-rules', module: 'pricing', entity: 'fare_rule', creates: true, action: 'FARE_RULE_CREATED' },
  { method: 'POST', path: '/pricing-fare-rules/with-slots', module: 'pricing', entity: 'fare_rule', creates: true, action: 'FARE_RULE_CREATED' },
  { method: 'PUT', path: '/pricing-fare-rules/:id', module: 'pricing', entity: 'fare_rule', action: 'FARE_RULE_UPDATED' },
  { method: 'PUT', path: '/pricing-fare-rules/with-slots/:id', module: 'pricing', entity: 'fare_rule', action: 'FARE_RULE_UPDATED' },
  { method: 'DELETE', path: '/pricing-fare-rules/:id', module: 'pricing', entity: 'fare_rule', action: 'FARE_RULE_DELETED' },
  { method: 'POST', path: '/pricing-fare-rules/time-slots', module: 'pricing', entity: 'time_slot', creates: true, action: 'TIME_SLOT_CREATED' },
  { method: 'POST', path: '/pricing-fare-rules/time-slots/bulk', module: 'pricing', entity: 'time_slot', action: 'TIME_SLOTS_SAVED', id: () => undefined },
  { method: 'PUT', path: '/pricing-fare-rules/time-slots/:id', module: 'pricing', entity: 'time_slot', action: 'TIME_SLOT_UPDATED' },
  { method: 'DELETE', path: '/pricing-fare-rules/time-slots/:id', module: 'pricing', entity: 'time_slot', action: 'TIME_SLOT_DELETED' },
  { method: 'POST', path: '/price-settings', module: 'pricing', entity: 'price_setting', action: 'PRICE_SETTING_CREATED', id: (c) => str(c.body.location_id) },
  { method: 'POST', path: '/price-settings/bulk', module: 'pricing', entity: 'price_setting', action: 'PRICE_SETTINGS_SAVED', id: () => undefined },
  { method: 'PUT', path: '/price-settings/:location_id', module: 'pricing', entity: 'price_setting', action: 'PRICE_SETTING_UPDATED' },
  { method: 'DELETE', path: '/price-settings/:location_id', module: 'pricing', entity: 'price_setting', action: 'PRICE_SETTING_DELETED' },
  { method: 'POST', path: '/packages', module: 'pricing', entity: 'package', snapshot: 'package', creates: true, action: 'PACKAGE_CREATED' },
  { method: 'PUT', path: '/packages/:id', module: 'pricing', entity: 'package', snapshot: 'package', action: 'PACKAGE_UPDATED' },
  { method: 'DELETE', path: '/packages/:id', module: 'pricing', entity: 'package', snapshot: 'package', action: 'PACKAGE_DELETED' },
  { method: 'POST', path: '/hotspots', module: 'pricing', entity: 'hotspot', snapshot: 'hotspot', creates: true, action: 'HOTSPOT_CREATED' },
  { method: 'PUT', path: '/hotspots/:hotspot_id', module: 'pricing', entity: 'hotspot', snapshot: 'hotspot', action: 'HOTSPOT_UPDATED' },
  { method: 'DELETE', path: '/hotspots/:hotspot_id', module: 'pricing', entity: 'hotspot', snapshot: 'hotspot', action: 'HOTSPOT_DELETED' },
  { method: 'POST', path: '/taxes/create', module: 'taxes', entity: 'tax', snapshot: 'tax', creates: true, action: 'TAX_CREATED' },
  { method: 'PATCH', path: '/taxes/update/:id', module: 'taxes', entity: 'tax', snapshot: 'tax', action: 'TAX_UPDATED' },
  { method: 'PATCH', path: '/taxes/status/:id', module: 'taxes', entity: 'tax', snapshot: 'tax', action: (c) => (c.after?.is_active === false ? 'TAX_DISABLED' : 'TAX_ENABLED') },
  { method: 'DELETE', path: '/taxes/delete/:id', module: 'taxes', entity: 'tax', snapshot: 'tax', action: 'TAX_DELETED' },

  // ── Plans, wallets, promotions ────────────────────────────────────
  { method: 'POST', path: '/recharge-plans/create', module: 'recharge', entity: 'recharge_plan', snapshot: 'recharge_plan', creates: true, action: 'RECHARGE_PLAN_CREATED' },
  { method: 'PATCH', path: '/recharge-plans/update/:id', module: 'recharge', entity: 'recharge_plan', snapshot: 'recharge_plan', action: 'RECHARGE_PLAN_UPDATED' },
  { method: 'PATCH', path: '/recharge-plans/status/:id', module: 'recharge', entity: 'recharge_plan', snapshot: 'recharge_plan', action: (c) => (c.after?.is_active === false ? 'RECHARGE_PLAN_DISABLED' : 'RECHARGE_PLAN_ENABLED') },
  { method: 'DELETE', path: '/recharge-plans/delete/:id', module: 'recharge', entity: 'recharge_plan', snapshot: 'recharge_plan', action: 'RECHARGE_PLAN_DELETED' },
  { method: 'POST', path: '/recharge-plans/notify-expiring', module: 'recharge', entity: 'reminder', action: 'RECHARGE_REMINDERS_SENT', id: () => undefined },
  { method: 'POST', path: '/recharge-plans/notify-all-expired', module: 'recharge', entity: 'reminder', action: 'RECHARGE_REMINDERS_SENT', id: () => undefined },
  { method: 'POST', path: '/recharge-plans/notify-individual', module: 'recharge', entity: 'driver', snapshot: 'driver', action: 'RECHARGE_REMINDER_SENT', id: (c) => str(c.body.driverId) || str(c.body.driver_id) },
  { method: 'POST', path: '/ride-wallet/driver/:driverId/adjust', module: 'recharge', entity: 'driver', snapshot: 'driver', action: 'RIDE_WALLET_ADJUSTED', detail: money, reason: reasonFrom },
  { method: 'POST', path: '/main-wallet/driver/:driverId/adjust', module: 'finance', entity: 'driver', snapshot: 'driver', action: 'MAIN_WALLET_ADJUSTED', detail: money, reason: reasonFrom },
  { method: 'PATCH', path: '/ride-wallet/config', module: 'recharge', entity: 'ride_wallet_config', action: 'RIDE_WALLET_SETTINGS_UPDATED', id: () => undefined },
  { method: 'POST', path: '/coupons/create', module: 'coupons', entity: 'coupon', snapshot: 'coupon', creates: true, action: 'COUPON_CREATED' },
  { method: 'PATCH', path: '/coupons/update/:id', module: 'coupons', entity: 'coupon', snapshot: 'coupon', action: 'COUPON_UPDATED' },
  { method: 'PATCH', path: '/coupons/status/:id', module: 'coupons', entity: 'coupon', snapshot: 'coupon', action: (c) => (c.after?.is_active === false ? 'COUPON_DISABLED' : 'COUPON_ENABLED') },
  { method: 'DELETE', path: '/coupons/delete/:id', module: 'coupons', entity: 'coupon', snapshot: 'coupon', action: 'COUPON_DELETED' },
  { method: 'POST', path: '/coupons/notify/:id', module: 'coupons', entity: 'coupon', snapshot: 'coupon', action: 'COUPON_ANNOUNCED' },
  { method: 'POST', path: '/promos', module: 'promos', entity: 'promo', snapshot: 'promo', creates: true, action: 'PROMO_CREATED' },
  { method: 'PUT', path: '/promos/:id', module: 'promos', entity: 'promo', snapshot: 'promo', action: 'PROMO_UPDATED' },
  { method: 'PATCH', path: '/promos/:id/toggle', module: 'promos', entity: 'promo', snapshot: 'promo', action: (c) => (c.after?.is_active === false ? 'PROMO_DISABLED' : 'PROMO_ENABLED') },
  { method: 'DELETE', path: '/promos/:id', module: 'promos', entity: 'promo', snapshot: 'promo', action: 'PROMO_DELETED' },
  { method: 'POST', path: '/promos/notify/:id', module: 'promos', entity: 'promo', snapshot: 'promo', action: 'PROMO_ANNOUNCED' },

  // ── Trips, support, safety ────────────────────────────────────────
  { method: 'PUT', path: '/trip-verification/verify/:id', module: 'trips', entity: 'trip', action: 'TRIP_VERIFIED', reason: reasonFrom },
  { method: 'PUT', path: '/trip-verification/verify-granular/:id', module: 'trips', entity: 'trip', action: 'TRIP_VERIFIED', reason: reasonFrom },
  { method: 'POST', path: '/trips/cancel/:id', module: 'trips', entity: 'trip', action: 'TRIP_CANCELLED', reason: reasonFrom },
  { method: 'POST', path: '/trips/:id/assign', module: 'trips', entity: 'trip', action: 'TRIP_ASSIGNED' },
  { method: 'POST', path: '/trips/create', module: 'trips', entity: 'trip', creates: true, action: 'TRIP_CREATED' },
  { method: 'PATCH', path: '/trips/update/:id', module: 'trips', entity: 'trip', action: 'TRIP_UPDATED' },
  { method: 'POST', path: '/trips/:id/actions/assign', module: 'trips', entity: 'trip', snapshot: 'trip', action: (c) => (c.before?.driver_id ? 'TRIP_REASSIGNED' : 'TRIP_ASSIGNED'), reason: (b) => str(b.note), detail: (c) => (c.after?.driver_name ? `to ${c.after.driver_name}` : undefined) },
  { method: 'POST', path: '/trips/:id/actions/notify', module: 'trips', entity: 'trip', action: 'TRIP_DRIVERS_NOTIFIED', detail: (c) => (Number(c.body.radius) ? `within ${Number(c.body.radius) >= 1000 ? `${Number(c.body.radius) / 1000} km` : `${c.body.radius} m`}` : undefined) },
  { method: 'POST', path: '/trips/:id/actions/fare', module: 'trips', entity: 'trip', snapshot: 'trip', action: 'TRIP_FARE_CHANGED', reason: reasonFrom, detail: (c) => (c.before && c.after && c.before.total_fare !== c.after.total_fare ? `₹${Number(c.before.total_fare ?? 0).toLocaleString('en-IN')} → ₹${Number(c.after.total_fare ?? 0).toLocaleString('en-IN')}` : undefined) },
  { method: 'POST', path: '/trips/:id/actions/cancel', module: 'trips', entity: 'trip', snapshot: 'trip', action: 'TRIP_CANCELLED', reason: (b) => [str(b.cancel_reason), str(b.reason)].filter(Boolean).join(': ') || undefined },
  { method: 'POST', path: '/trips/:id/actions/complete', module: 'trips', entity: 'trip', snapshot: 'trip', action: 'TRIP_FORCE_COMPLETED', reason: reasonFrom },
  { method: 'PUT', path: '/support-management/tickets/:id/status', module: 'support_tickets', entity: 'driver_ticket', action: 'TICKET_STATUS_CHANGED', detail: (c) => str(c.body.status) },
  { method: 'PATCH', path: '/support-management/tickets/user/:id/status', module: 'support_tickets', entity: 'rider_ticket', action: 'TICKET_STATUS_CHANGED', detail: (c) => str(c.body.status) },
  { method: 'POST', path: '/support-management/tickets/:id/messages', module: 'support_tickets', entity: 'driver_ticket', action: 'TICKET_REPLIED' },
  { method: 'POST', path: '/support-management/tickets/user/:id/messages', module: 'support_tickets', entity: 'rider_ticket', action: 'TICKET_REPLIED' },
  { method: 'POST', path: '/support-management/inbox/:side/:id/resolve', module: 'support_tickets', entity: 'ticket', id: (c) => c.params.id, action: 'TICKET_RESOLVED' },
  { method: 'PATCH', path: '/support-management/inbox/:side/:id', module: 'support_tickets', entity: 'ticket', id: (c) => c.params.id, action: 'TICKET_UPDATED' },
  { method: 'POST', path: '/sos/acknowledge', module: 'drivers', entity: 'sos', id: (c) => str(c.body.sosId) || str(c.body.sos_id) || str(c.body.id), action: 'SOS_ACKNOWLEDGED' },
  { method: 'POST', path: '/sos/resolve', module: 'drivers', entity: 'sos', id: (c) => str(c.body.sosId) || str(c.body.sos_id) || str(c.body.id), action: 'SOS_RESOLVED', reason: reasonFrom },
  { method: 'POST', path: '/call-management/calls', module: 'support_tickets', entity: 'call', creates: true, action: 'CALL_LOGGED' },
  { method: 'POST', path: '/call-management/dial', module: 'support_tickets', entity: 'call', creates: true, action: 'CALL_PLACED' },
  // Driver outreach
  { method: 'POST', path: '/driver-reconciliation/process', module: 'drivers_outreach', entity: 'outreach_upload', id: () => undefined, action: 'LEADS_IMPORTED', detail: (c) => str(c.body.filename), dropBody: true },
  { method: 'POST', path: '/driver-reconciliation/sync', module: 'drivers_outreach', entity: 'outreach_lead', id: () => undefined, action: 'LEADS_SYNCED' },
  { method: 'POST', path: '/driver-reconciliation/whatsapp-campaign', module: 'drivers_outreach', entity: 'outreach_lead', bulk: { ids: (b) => (Array.isArray(b.rowIds) ? b.rowIds.map(String) : []) }, action: 'LEAD_WHATSAPP_SENT' },
  { method: 'POST', path: '/driver-reconciliation/leads', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', creates: true, action: 'LEAD_CREATED' },
  { method: 'POST', path: '/driver-reconciliation/leads/bulk', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', bulk: { ids: leadIds, ok: okResults }, action: (c) => BULK_LEAD_ACTION[String(c.body.action)] || 'LEAD_UPDATED', detail: (c) => str(c.body.status), reason: reasonFrom },
  { method: 'POST', path: '/driver-reconciliation/leads/bulk-delete', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', bulk: { ids: leadIds, ok: okResults }, action: 'LEAD_DELETED' },
  { method: 'PATCH', path: '/driver-reconciliation/leads/:id', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_UPDATED' },
  { method: 'DELETE', path: '/driver-reconciliation/leads/:id', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_DELETED' },
  { method: 'POST', path: '/driver-reconciliation/leads/:id/status', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_STATUS_CHANGED', detail: (c) => str(c.body.status), reason: reasonFrom },
  { method: 'POST', path: '/driver-reconciliation/leads/:id/contacts', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_CONTACTED', detail: (c) => [str(c.body.channel), str(c.body.outcome)].filter(Boolean).join(' · ') || undefined },
  { method: 'POST', path: '/driver-reconciliation/leads/:id/notes', module: 'drivers_outreach', entity: 'outreach_lead', action: 'LEAD_NOTE_ADDED' },
  { method: 'POST', path: '/driver-reconciliation/leads/:id/assign', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_ASSIGNED' },
  { method: 'POST', path: '/driver-reconciliation/leads/:id/refresh', module: 'drivers_outreach', entity: 'outreach_lead', snapshot: 'outreach_lead', action: 'LEAD_SIGNUP_CHECKED' },
  { method: 'POST', path: '/notification-management/dispatch', module: 'notifications', entity: 'notification', action: 'NOTIFICATION_SENT', id: () => undefined, detail: (c) => str(c.body.title) },
];

export const COMPILED_RULES: CompiledRule[] = RULES.map((r) => ({ ...r, compiled: compilePath(r.path) }));

/** Phrases that read well before the record's name: "Blocked driver" + " Ravi (T2D0042)". */
export const ACTION_LABELS: Record<string, string> = {
  LEADS_IMPORTED: 'Imported outreach leads',
  LEADS_SYNCED: 'Synced outreach leads with driver accounts',
  LEAD_CREATED: 'Added outreach lead',
  LEAD_UPDATED: 'Edited outreach lead',
  LEAD_DELETED: 'Deleted outreach lead',
  LEAD_STATUS_CHANGED: 'Changed outreach status of',
  LEAD_CONTACTED: 'Logged a contact with',
  LEAD_WHATSAPP_SENT: 'Sent WhatsApp to lead',
  LEAD_NOTE_ADDED: 'Added a note on lead',
  LEAD_ASSIGNED: 'Changed owner of lead',
  LEAD_SIGNUP_CHECKED: 'Checked signup of lead',
  DRIVER_APPROVED: 'Approved driver',
  DRIVER_KYC_REJECTED: 'Rejected KYC of driver',
  DRIVER_BLOCKED: 'Blocked driver',
  DRIVER_SUSPENDED: 'Suspended driver',
  DRIVER_ACTIVATED: 'Activated driver',
  DRIVER_REINSTATED: 'Reinstated driver',
  DRIVER_DEACTIVATED: 'Deactivated driver',
  DRIVER_STATUS_CHANGED: 'Changed status of driver',
  DRIVER_UPDATED: 'Edited driver',
  DRIVER_CREATED: 'Added driver',
  DRIVER_FORCED_OFFLINE: 'Took offline driver',
  DRIVER_NOTE_ADDED: 'Added a note on driver',
  DRIVER_NOTE_DELETED: 'Deleted a note on driver',
  DRIVER_DOCUMENTS_APPROVED: 'Approved all documents of driver',
  DOCUMENT_APPROVED: 'Approved document',
  DOCUMENT_REJECTED: 'Rejected document',
  DOCUMENT_STATUS_CHANGED: 'Changed status of document',
  DOCUMENT_EXPIRY_SET: 'Set expiry of document',
  DRIVING_TEST_APPROVED: 'Passed',
  DRIVING_TEST_REJECTED: 'Failed',
  DRIVING_TEST_RETEST_REQUESTED: 'Asked for a retest:',
  VIDEO_KYC_APPROVED: 'Approved video KYC',
  VIDEO_KYC_REJECTED: 'Rejected video KYC',
  VIDEO_KYC_REQUESTED: 'Requested video KYC from driver',
  VIDEO_KYC_SCHEDULED: 'Scheduled video KYC for driver',
  RIDER_BLOCKED: 'Blocked rider',
  RIDER_SUSPENDED: 'Suspended rider',
  RIDER_ACTIVATED: 'Activated rider',
  RIDER_REINSTATED: 'Reinstated rider',
  RIDER_DEACTIVATED: 'Deactivated rider',
  RIDER_STATUS_CHANGED: 'Changed status of rider',
  RIDER_UPDATED: 'Edited rider',
  RIDER_CREATED: 'Added rider',
  RIDER_DELETED: 'Deleted rider',
  RIDER_NOTE_ADDED: 'Added a note on rider',
  RIDER_NOTE_DELETED: 'Deleted a note on rider',
  ROLE_CREATED: 'Created role',
  ROLE_PERMISSIONS_CHANGED: 'Changed permissions of role',
  ROLE_TYPE_CHANGED: 'Changed type of role',
  ROLE_DELETED: 'Deleted role',
  ADMIN_CREATED: 'Added admin',
  ADMIN_UPDATED: 'Edited admin',
  ADMIN_ROLE_CHANGED: 'Changed role of admin',
  ADMIN_PASSWORD_SET: 'Set a new password for admin',
  ADMIN_DELETED: 'Removed admin',
  ADMIN_SIGNED_IN: 'Signed in',
  ADMIN_PASSWORD_CHANGED: 'Changed their password',
  ADMIN_PASSWORD_RESET: 'Reset their password by email',
  ADMIN_PROFILE_UPDATED: 'Updated their profile',
  RIDE_PRICING_CREATED: 'Created ride pricing',
  RIDE_PRICING_UPDATED: 'Edited ride pricing',
  RIDE_PRICING_DELETED: 'Deleted ride pricing',
  RIDE_PRICING_ACTIVATED: 'Made live ride pricing',
  RIDE_PRICING_DEACTIVATED: 'Turned off ride pricing',
  PRICING_SYSTEM_SWITCHED: 'Switched the pricing system',
  PRICE_MATRIX_ROW_CREATED: 'Added price matrix row',
  PRICE_MATRIX_ROW_UPDATED: 'Edited price matrix row',
  PRICE_MATRIX_ROW_DELETED: 'Deleted price matrix row',
  PRICE_MATRIX_SAVED: 'Saved the price matrix',
  PRICE_MATRIX_CLEARED: 'Cleared the price matrix',
  FARE_RULE_CREATED: 'Created a fare rule',
  FARE_RULE_UPDATED: 'Edited a fare rule',
  FARE_RULE_DELETED: 'Deleted a fare rule',
  TIME_SLOT_CREATED: 'Added a time slot',
  TIME_SLOTS_SAVED: 'Saved time slots',
  TIME_SLOT_UPDATED: 'Edited a time slot',
  TIME_SLOT_DELETED: 'Deleted a time slot',
  PRICE_SETTING_CREATED: 'Added a location price',
  PRICE_SETTINGS_SAVED: 'Saved location prices',
  PRICE_SETTING_UPDATED: 'Edited a location price',
  PRICE_SETTING_DELETED: 'Deleted a location price',
  PACKAGE_CREATED: 'Created package',
  PACKAGE_UPDATED: 'Edited package',
  PACKAGE_DELETED: 'Deleted package',
  HOTSPOT_CREATED: 'Created hotspot',
  HOTSPOT_UPDATED: 'Edited hotspot',
  HOTSPOT_DELETED: 'Deleted hotspot',
  TAX_CREATED: 'Created tax',
  TAX_UPDATED: 'Edited tax',
  TAX_ENABLED: 'Turned on tax',
  TAX_DISABLED: 'Turned off tax',
  TAX_DELETED: 'Deleted tax',
  RECHARGE_PLAN_CREATED: 'Created plan',
  RECHARGE_PLAN_UPDATED: 'Edited plan',
  RECHARGE_PLAN_ENABLED: 'Turned on plan',
  RECHARGE_PLAN_DISABLED: 'Turned off plan',
  RECHARGE_PLAN_DELETED: 'Deleted plan',
  RECHARGE_REMINDERS_SENT: 'Sent recharge reminders',
  RECHARGE_REMINDER_SENT: 'Sent a recharge reminder to driver',
  RIDE_WALLET_ADJUSTED: 'Adjusted ride wallet of driver',
  MAIN_WALLET_ADJUSTED: 'Adjusted main wallet of driver',
  RIDE_WALLET_SETTINGS_UPDATED: 'Changed ride wallet settings',
  COUPON_CREATED: 'Created coupon',
  COUPON_UPDATED: 'Edited coupon',
  COUPON_ENABLED: 'Turned on coupon',
  COUPON_DISABLED: 'Turned off coupon',
  COUPON_DELETED: 'Deleted coupon',
  COUPON_ANNOUNCED: 'Announced coupon',
  PROMO_CREATED: 'Created promo',
  PROMO_UPDATED: 'Edited promo',
  PROMO_ENABLED: 'Turned on promo',
  PROMO_DISABLED: 'Turned off promo',
  PROMO_DELETED: 'Deleted promo',
  PROMO_ANNOUNCED: 'Announced promo',
  TRIP_VERIFIED: 'Verified trip',
  TRIP_CANCELLED: 'Cancelled trip',
  TRIP_ASSIGNED: 'Assigned trip',
  TRIP_CREATED: 'Created trip',
  TRIP_UPDATED: 'Edited trip',
  TRIP_REASSIGNED: 'Reassigned trip',
  TRIP_DRIVERS_NOTIFIED: 'Sent to nearby drivers: trip',
  TRIP_FARE_CHANGED: 'Changed fare of trip',
  TRIP_FORCE_COMPLETED: 'Marked completed: trip',
  TICKET_STATUS_CHANGED: 'Changed status of ticket',
  TICKET_REPLIED: 'Replied on ticket',
  TICKET_RESOLVED: 'Resolved ticket',
  TICKET_UPDATED: 'Updated ticket',
  SOS_ACKNOWLEDGED: 'Acknowledged SOS',
  SOS_RESOLVED: 'Resolved SOS',
  CALL_LOGGED: 'Logged a call',
  CALL_PLACED: 'Placed a call',
  NOTIFICATION_SENT: 'Sent a notification',
  // Finance (written by the booking API)
  PENALTY_APPROVED: 'Approved penalty',
  PENALTY_REJECTED: 'Rejected penalty',
  PENALTY_WAIVED: 'Waived penalty',
  PENALTY_REVERSED: 'Reversed penalty',
  REFUND_CREATED: 'Raised refund',
  REFUND_APPROVED: 'Approved refund',
  REFUND_REJECTED: 'Rejected refund',
  POLICY_PUBLISHED: 'Published cancellation policy',
  CONFIG_UPDATED: 'Changed finance settings',
};

/** Readable names for the module filter. */
export const MODULE_LABELS: Record<string, string> = {
  drivers: 'Drivers',
  customers: 'Riders',
  roles: 'Roles',
  admins: 'Admins',
  pricing: 'Pricing',
  taxes: 'Taxes',
  recharge: 'Plans & wallets',
  finance: 'Finance',
  coupons: 'Coupons',
  promos: 'Promos',
  trips: 'Trips',
  support_tickets: 'Support',
  notifications: 'Notifications',
  enquiries: 'Enquiries',
  drivers_outreach: 'Driver outreach',
  settings: 'Settings',
  locations: 'Locations',
  account: 'Own account',
};

/** Rules first, in order; null when no rule matches (the route is then recorded generically). */
export function findRule(method: string, path: string): { rule: CompiledRule; params: Record<string, string> } | null {
  for (const rule of COMPILED_RULES) {
    if (rule.method !== method) continue;
    const m = rule.compiled.regex.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    rule.compiled.names.forEach((n, i) => {
      params[n] = decodeURIComponent(m[i + 1]);
    });
    return { rule, params };
  }
  return null;
}
