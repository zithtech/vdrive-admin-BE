/** Helpers shared by the admin list endpoints (drivers, riders): query-string parsing and CSV. */

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Reads a comma-separated (or repeated) query value as a list of non-empty strings. */
export const listParam = (raw: unknown): string[] =>
  (Array.isArray(raw) ? raw : [raw])
    .flatMap((v) => (typeof v === 'string' ? v.split(',') : []))
    .map((v) => v.trim())
    .filter(Boolean);

export const numberParam = (raw: unknown): number | undefined => {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
};

/** A YYYY-MM-DD query value, or undefined. */
export const dateParam = (raw: unknown): string | undefined =>
  typeof raw === 'string' && DATE_RE.test(raw) ? raw : undefined;

/** `%term%` for ILIKE, with the user's own %, _ and \ matched literally. */
export const likePattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * One CSV cell. Quotes when needed, and defuses values a spreadsheet would run as a formula
 * (=, +, -, @, tab, CR at the start), since names and reasons are user-entered.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Plain numbers and phone numbers ("+91 98400 11507", "-120.50") are safe as they are.
  const numeric = /^[+-]?\d[\d\s.-]*$/.test(text);
  if (/^[=+\-@\t\r]/.test(text) && !numeric) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Header row plus data rows, with a BOM so Excel reads ₹ and Tamil names as UTF-8. */
// The base no-unused-vars rule misreads parameter names in function types.
// eslint-disable-next-line no-unused-vars
export function csvDocument<R>(columns: [string, (r: R) => unknown][], rows: R[]): string {
  const lines = [
    columns.map(([title]) => csvCell(title)).join(','),
    ...rows.map((r) => columns.map(([, get]) => csvCell(get(r))).join(',')),
  ];
  return '\uFEFF' + lines.join('\r\n');
}
