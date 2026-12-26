// src/modules/driver-reconciliation/outreach.rules.ts
/**
 * The driver outreach pipeline: which statuses exist and which moves between them are allowed.
 * Pure functions, so the rules are tested without a database.
 */

export const OUTREACH_STATUSES = [
  'new',
  'contacted',
  'interested',
  'follow_up',
  'not_reachable',
  'not_interested',
  'invalid',
  'converted',
] as const;
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number];

/** Still being worked. */
export const OPEN_STATUSES: OutreachStatus[] = ['new', 'contacted', 'interested', 'follow_up', 'not_reachable'];
/** Closed by an admin, with a reason. */
export const CLOSED_STATUSES: OutreachStatus[] = ['not_interested', 'invalid'];

export const CONTACT_OUTCOMES = {
  call: ['connected', 'no_answer', 'busy', 'switched_off', 'wrong_number'],
  whatsapp: ['message_sent', 'replied', 'not_on_whatsapp'],
  sms: ['message_sent', 'replied'],
} as const;
export type ContactChannel = keyof typeof CONTACT_OUTCOMES;
export const CONTACT_CHANNELS = Object.keys(CONTACT_OUTCOMES) as ContactChannel[];

/** Driver onboarding steps that mean signup is finished. */
export const ONBOARDED_STEPS = ['ONBOARDING_COMPLETED', 'SUBSCRIPTION_ACTIVE', 'ACTIVE'];

export const isOutreachStatus = (v: unknown): v is OutreachStatus =>
  typeof v === 'string' && (OUTREACH_STATUSES as readonly string[]).includes(v);

export const isOnboarded = (m: { has_profile?: boolean; onboarding_status?: string | null }) =>
  Boolean(m.has_profile) || ONBOARDED_STEPS.includes(String(m.onboarding_status || '').toUpperCase());

/** Digits only, without +91 / leading 0, so a sheet's "+91 98765 43210" matches the driver's 9876543210. */
export function normalizePhone(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  let digits = String(v).replace(/\D/g, '');
  if (!digits) return undefined;
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

export const isValidPhone = (digits: string) => /^\d{10,15}$/.test(digits);
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface LeadState {
  status: OutreachStatus;
  nextFollowUpAt: Date | null;
  closedReason: string | null;
}

export interface StatusRequest {
  status: OutreachStatus;
  /** undefined: not given. null: clear it. */
  followUpAt?: Date | null;
  reason?: string;
}

export interface StatusPlan {
  status: OutreachStatus;
  nextFollowUpAt: Date | null;
  closedReason: string | null;
  statusChanged: boolean;
  followUpChanged: boolean;
}

const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/**
 * Works out the lead's next state, or why the move isn't allowed.
 * `allowNoop` is for logging a call: the call is recorded even when the status stays as it is.
 */
export function planStatusChange(
  current: LeadState,
  req: StatusRequest,
  opts: { now?: Date; allowNoop?: boolean } = {}
): { plan: StatusPlan } | { error: string } {
  const now = opts.now ?? new Date();
  const next = req.status;
  const reason = req.reason?.trim() || undefined;

  if (!isOutreachStatus(next)) return { error: 'Unknown outreach status' };
  if (next === 'converted' && current.status !== 'converted') {
    return { error: 'A lead becomes Onboarded on its own once the driver finishes signup. Use "Check signup" to refresh it.' };
  }
  if (current.status === 'converted' && (next !== 'converted' || req.followUpAt)) {
    return { error: 'This driver has already finished signup, so the lead is closed as Onboarded.' };
  }

  const closed = CLOSED_STATUSES.includes(next);
  if (closed && !reason) return { error: 'Say why the lead is being closed' };
  if (closed && req.followUpAt) return { error: 'A closed lead has no follow-up' };
  if (next === 'new' && current.status !== 'new') return { error: 'A lead that has been worked on cannot go back to New' };
  if (req.followUpAt && req.followUpAt.getTime() <= now.getTime()) return { error: 'The follow-up time has to be in the future' };

  const statusChanged = next !== current.status;
  let nextFollowUpAt: Date | null;
  if (closed || next === 'converted') nextFollowUpAt = null;
  else if (req.followUpAt !== undefined) nextFollowUpAt = req.followUpAt;
  else nextFollowUpAt = statusChanged ? null : current.nextFollowUpAt;

  if (next === 'follow_up' && !nextFollowUpAt) return { error: 'Pick when to follow up' };

  const closedReason = closed ? (reason ?? null) : null;
  const followUpChanged = !sameTime(nextFollowUpAt, current.nextFollowUpAt);
  const reasonChanged = closedReason !== current.closedReason;

  if (!statusChanged && !followUpChanged && !reasonChanged && !opts.allowNoop) return { error: 'Nothing to change' };
  return { plan: { status: next, nextFollowUpAt, closedReason, statusChanged, followUpChanged } };
}

export function outcomeError(channel: unknown, outcome: unknown): string | null {
  if (!CONTACT_CHANNELS.includes(channel as ContactChannel)) return 'Unknown contact channel';
  const allowed = CONTACT_OUTCOMES[channel as ContactChannel] as readonly string[];
  if (!allowed.includes(String(outcome))) return `Outcome must be one of: ${allowed.join(', ')}`;
  return null;
}
