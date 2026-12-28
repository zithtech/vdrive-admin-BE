import { query } from '../../shared/database';

/**
 * Compliance checks for one driver, computed in SQL so the fleet list, its "Needs attention"
 * view, the counts and the profile page all use the same rules.
 *
 * Each issue is { code, severity, doc_type?, date?, value? }. "critical" and "warning" issues put
 * a driver in Needs attention; "info" issues are shown on the profile only.
 */

export const EXPIRY_WARNING_DAYS = 30;
export const LOW_RATING_THRESHOLD = 3.5;
export const LOW_RATING_MIN_TRIPS = 5;
/** Documents every fleet driver must have on file (same list the onboarding stage check uses). */
export const MANDATORY_DOC_TYPES = ['aadhaar_card', 'driving_license', 'pan_card', 'profile_selfie'];

export const ISSUE_CODES = [
  'DOC_EXPIRED',
  'DOC_EXPIRING',
  'DOC_MISSING',
  'DOC_REJECTED',
  'DOC_PENDING',
  'OPEN_SOS',
  'LOW_RATING',
  'LICENSE_EXPIRY_UNKNOWN',
  'WALLET_EMPTY',
] as const;
export type IssueCode = (typeof ISSUE_CODES)[number];
export type IssueSeverity = 'critical' | 'warning' | 'info';

export interface ComplianceIssue {
  code: IssueCode;
  severity: IssueSeverity;
  doc_type?: string;
  /** YYYY-MM-DD (document expiry). */
  date?: string;
  /** Rating for LOW_RATING, open alerts for OPEN_SOS. */
  value?: number;
}

const TODAY = `(NOW() AT TIME ZONE 'Asia/Kolkata')::date`;

/**
 * OCR'd expiry ("DD/MM/YYYY" or "DD-MM-YYYY") as a date, or NULL. Built with make_date and the
 * day clamped to the month's length, so a misread value can never make the query fail.
 */
export const OCR_EXPIRY = (col: string) => `(
  CASE WHEN ${col} ~ '^\\s*\\d{2}[/-]\\d{2}[/-]\\d{4}\\s*$'
        AND substring(TRIM(${col}) from 4 for 2)::int BETWEEN 1 AND 12
        AND substring(TRIM(${col}) from 1 for 2)::int BETWEEN 1 AND 31
        AND substring(TRIM(${col}) from 7 for 4)::int BETWEEN 1950 AND 2150
  THEN make_date(substring(TRIM(${col}) from 7 for 4)::int, substring(TRIM(${col}) from 4 for 2)::int, 1)
       + (LEAST(
            substring(TRIM(${col}) from 1 for 2)::int,
            EXTRACT(DAY FROM make_date(substring(TRIM(${col}) from 7 for 4)::int, substring(TRIM(${col}) from 4 for 2)::int, 1)
                            + INTERVAL '1 month - 1 day')::int
          ) - 1)
  END)`;

/** The expiry an admin entered wins; otherwise what OCR read off the document. */
const EFFECTIVE_EXPIRY = `COALESCE(dd.expiry_date, ${OCR_EXPIRY('dd.ocr_extracted_expiry')}, ${OCR_EXPIRY(`dd.extracted_data->>'extracted_expiry'`)})`;

const RIDE_WALLET_BALANCE = `COALESCE((SELECT drw.available_balance FROM driver_ride_wallets drw WHERE drw.driver_id = d.id LIMIT 1), 0)`;

const OPEN_SOS_COUNT = `(
  (SELECT COUNT(*) FROM sos_events s
    WHERE s.user_id = d.id AND UPPER(COALESCE(s.status, '')) NOT IN ('RESOLVED', 'CANCELLED'))
  + (SELECT COUNT(*) FROM sos_events s JOIN trips t ON t.trip_id = s.trip_id
    WHERE t.driver_id = d.id AND s.user_id IS DISTINCT FROM d.id
      AND UPPER(COALESCE(s.status, '')) NOT IN ('RESOLVED', 'CANCELLED'))
)`;

/**
 * `CROSS JOIN LATERAL (...) c` that adds `c.compliance` (jsonb array, worst first) for driver `d`.
 * The thresholds are constants, not user input, so they are inlined.
 */
export const COMPLIANCE_LATERAL = `CROSS JOIN LATERAL (
  SELECT COALESCE(jsonb_agg(x.issue ORDER BY x.rank, x.issue->>'date' NULLS LAST, x.issue->>'doc_type'), '[]'::jsonb) AS compliance
  FROM (
    WITH docs AS (
      SELECT dd.document_type, LOWER(COALESCE(dd.status, 'pending')) AS status, ${EFFECTIVE_EXPIRY} AS exp
      FROM driver_documents dd
      WHERE dd.driver_id = d.id
    )
    SELECT CASE WHEN exp < ${TODAY} THEN 0 ELSE 1 END AS rank,
           jsonb_build_object(
             'code', CASE WHEN exp < ${TODAY} THEN 'DOC_EXPIRED' ELSE 'DOC_EXPIRING' END,
             'severity', CASE WHEN exp < ${TODAY} THEN 'critical' ELSE 'warning' END,
             'doc_type', document_type, 'date', exp::text) AS issue
      FROM docs WHERE exp IS NOT NULL AND exp <= ${TODAY} + ${EXPIRY_WARNING_DAYS} AND status <> 'rejected'
    UNION ALL
    SELECT 0, jsonb_build_object('code', 'DOC_MISSING', 'severity', 'critical', 'doc_type', t)
      FROM unnest(ARRAY[${MANDATORY_DOC_TYPES.map((t) => `'${t}'`).join(', ')}]) AS t
      WHERE NOT EXISTS (SELECT 1 FROM docs WHERE docs.document_type = t)
    UNION ALL
    SELECT 0, jsonb_build_object('code', 'OPEN_SOS', 'severity', 'critical', 'value', ${OPEN_SOS_COUNT})
      WHERE ${OPEN_SOS_COUNT} > 0
    UNION ALL
    SELECT 1, jsonb_build_object('code', 'DOC_REJECTED', 'severity', 'warning', 'doc_type', document_type)
      FROM docs WHERE status = 'rejected'
    UNION ALL
    SELECT 1, jsonb_build_object('code', 'DOC_PENDING', 'severity', 'warning', 'doc_type', document_type)
      FROM docs WHERE status NOT IN ('verified', 'rejected')
    UNION ALL
    SELECT 1, jsonb_build_object('code', 'LOW_RATING', 'severity', 'warning', 'value', ROUND(d.rating::numeric, 2))
      WHERE COALESCE(d.rating, 0) > 0 AND d.rating < ${LOW_RATING_THRESHOLD}
        AND (SELECT COUNT(*) FROM trips tr WHERE tr.driver_id = d.id AND tr.driver_rating > 0) >= ${LOW_RATING_MIN_TRIPS}
    UNION ALL
    SELECT 2, jsonb_build_object('code', 'LICENSE_EXPIRY_UNKNOWN', 'severity', 'info', 'doc_type', document_type)
      FROM docs WHERE document_type = 'driving_license' AND exp IS NULL AND status <> 'rejected'
    UNION ALL
    SELECT 2, jsonb_build_object('code', 'WALLET_EMPTY', 'severity', 'info')
      WHERE d.status::text = 'active' AND ${RIDE_WALLET_BALANCE} <= 0
  ) x
) c`;

/** True when the driver has something an admin should act on (critical or warning). */
export const NEEDS_ATTENTION = `jsonb_path_exists(c.compliance, '$[*] ? (@.severity != "info")')`;

/** Has at least one issue with one of the codes in the bound text[] parameter. */
export const HAS_ISSUE = (param: string) =>
  `EXISTS (SELECT 1 FROM jsonb_array_elements(c.compliance) e WHERE e->>'code' = ANY(${param}::text[]))`;

/** COUNT ... FILTER columns, one per issue code: issue_DOC_EXPIRED, … */
export const ISSUE_COUNT_COLUMNS = ISSUE_CODES.map(
  (code) => `COUNT(*) FILTER (WHERE c.compliance @> '[{"code":"${code}"}]')::int AS "issue_${code}"`
).join(',\n           ');

export const issueCountsFrom = (row: Record<string, unknown>) =>
  Object.fromEntries(ISSUE_CODES.map((code) => [code, Number(row[`issue_${code}`] || 0)])) as Record<IssueCode, number>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ComplianceError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export const DriverComplianceRepository = {
  /** Issues for one driver (any status, applicants included). Null when the driver doesn't exist. */
  async forDriver(driverId: string): Promise<ComplianceIssue[] | null> {
    if (!UUID_RE.test(driverId)) return null;
    const r = await query(`SELECT c.compliance FROM drivers d ${COMPLIANCE_LATERAL} WHERE d.id = $1 AND d.is_deleted = false`, [
      driverId,
    ]);
    return r.rows[0] ? (r.rows[0].compliance as ComplianceIssue[]) : null;
  },

  /** Records (or clears, with null) the expiry date of one of the driver's documents. */
  async setDocumentExpiry(driverId: string, documentId: string, expiry: string | null) {
    if (!UUID_RE.test(driverId) || !UUID_RE.test(documentId)) throw new ComplianceError(404, 'Document not found');
    const r = await query(
      `UPDATE driver_documents SET expiry_date = $3::date
        WHERE id = $2 AND driver_id = $1
        RETURNING id AS document_id, document_type, expiry_date::text AS expiry_date`,
      [driverId, documentId, expiry]
    );
    if (!r.rows[0]) throw new ComplianceError(404, 'Document not found');
    return r.rows[0] as { document_id: string; document_type: string; expiry_date: string | null };
  },
};

/** "YYYY-MM-DD" that is a real calendar date between 2000 and 2100, or null to clear. Undefined = invalid. */
export const parseExpiryInput = (v: unknown): string | null | undefined => {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return undefined;
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 2000 || y > 2100 || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  return v;
};
