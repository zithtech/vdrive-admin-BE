// src/modules/activity-log/activity.util.ts
/** Pure helpers for the activity log: redaction, diffs and route matching. No I/O. */
import { isIP } from 'net';

/** Keys whose values never reach the log, at any depth. */
const SECRET_KEY = /pass(word)?|otp|token|secret|(^|_)pin$|api_?key|authori[sz]ation|cookie|cvv|card_?number/i;
const MAX_STRING = 500;
const MAX_ARRAY = 50;
const MAX_DEPTH = 4;
const MAX_JSON = 8000;

/** A copy of a request body that is safe and small enough to keep: secrets masked, long values cut. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => redact(v, depth + 1));
    if (value.length > MAX_ARRAY) items.push(`… ${value.length - MAX_ARRAY} more`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? '[redacted]' : redact(v, depth + 1);
  }
  return out;
}

/** redact() plus a size cap: a huge body is replaced by the list of its keys. */
export function redactBody(body: unknown): unknown {
  if (body === undefined || body === null) return null;
  if (typeof body === 'object' && !Array.isArray(body) && Object.keys(body as object).length === 0) return null;
  const safe = redact(body);
  const json = JSON.stringify(safe);
  if (json.length <= MAX_JSON) return safe;
  return {
    truncated: true,
    keys: typeof body === 'object' && !Array.isArray(body) ? Object.keys(body as object).slice(0, 100) : undefined,
    length: Array.isArray(body) ? body.length : undefined,
  };
}

export type Snapshot = Record<string, unknown>;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The fields that differ between two snapshots, as matching `before` and `after` subsets.
 * Snapshot-only keys that start with `_` (labels) are ignored.
 */
export function diff(before: Snapshot | null, after: Snapshot | null): { before: Snapshot; after: Snapshot } | null {
  if (!before || !after) return null;
  const b: Snapshot = {};
  const a: Snapshot = {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (k.startsWith('_') || k === 'updated_at') continue;
    if (!same(before[k], after[k])) {
      b[k] = before[k] ?? null;
      a[k] = after[k] ?? null;
    }
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}

/** Removes label keys (`_label`) from a snapshot before it is stored. */
export const stripLabels = (s: Snapshot | null): Snapshot | null => {
  if (!s) return null;
  const out: Snapshot = {};
  for (const [k, v] of Object.entries(s)) if (!k.startsWith('_')) out[k] = v;
  return out;
};

export interface CompiledPath {
  regex: RegExp;
  names: string[];
}

/** '/drivers/:id/notes' → a regex for the path plus the param names, in order. */
export function compilePath(path: string): CompiledPath {
  const names: string[] = [];
  const source = path
    .split('/')
    .map((seg) => {
      if (seg.startsWith(':')) {
        names.push(seg.slice(1));
        return '([^/]+)';
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}/?$`, 'i'), names };
}

export function matchPath(compiled: CompiledPath, path: string): Record<string, string> | null {
  const m = compiled.regex.exec(path);
  if (!m) return null;
  const params: Record<string, string> = {};
  compiled.names.forEach((n, i) => {
    params[n] = decodeURIComponent(m[i + 1]);
  });
  return params;
}

/** An IP Postgres' INET accepts, or null ("::ffff:1.2.3.4" is fine; garbage is dropped). */
export const cleanIp = (ip?: string | null) => (ip && isIP(ip) ? ip : null);

/** 'DRIVER_BLOCKED' → 'Driver blocked' (fallback label for actions without one). */
export const humanize = (action: string) => {
  const s = action.toLowerCase().replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

/** The last path segment that looks like an id (uuid, number or code), for generic rows. */
export function guessEntityId(params: Record<string, string>, path: string): string | null {
  const fromParams = Object.values(params).find(Boolean);
  if (fromParams) return fromParams;
  const segs = path.split('/').filter(Boolean).reverse();
  const id = segs.find((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s) || /^\d+$/.test(s));
  return id || null;
}
