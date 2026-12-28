/*
 * Driver outreach pipeline rules (which status moves are allowed) and list filter parsing.
 * Pure functions: no database.
 */
import { normalizePhone, outcomeError, planStatusChange, type LeadState } from '../modules/driver-reconciliation/outreach.rules';
import { parseLeadFilters } from '../modules/driver-reconciliation/outreach.controller';

const NOW = new Date('2026-12-26T10:00:00Z');
const LATER = new Date('2026-12-27T05:00:00Z');
const EARLIER = new Date('2026-12-25T05:00:00Z');
const lead = (over: Partial<LeadState> = {}): LeadState => ({ status: 'new', nextFollowUpAt: null, closedReason: null, ...over });
const plan = (cur: LeadState, req: Parameters<typeof planStatusChange>[1], allowNoop = false) =>
  planStatusChange(cur, req, { now: NOW, allowNoop });

describe('normalizePhone', () => {
  const cases: [unknown, string | undefined][] = [
    ['+91 98765 43210', '9876543210'],
    ['919876543210', '9876543210'],
    ['09876543210', '9876543210'],
    [9876543210, '9876543210'],
    ['98765-43210', '9876543210'],
    ['', undefined],
    [null, undefined],
  ];
  for (const [input, out] of cases) it(`${JSON.stringify(input)} → ${out}`, () => expect(normalizePhone(input)).toBe(out));
});

describe('planStatusChange', () => {
  it('moves a new lead to contacted', () => {
    expect(plan(lead(), { status: 'contacted' })).toEqual({
      plan: { status: 'contacted', nextFollowUpAt: null, closedReason: null, statusChanged: true, followUpChanged: false },
    });
  });

  it('needs a time for a follow-up, and the time must be in the future', () => {
    expect(plan(lead(), { status: 'follow_up' })).toEqual({ error: 'Pick when to follow up' });
    expect(plan(lead(), { status: 'follow_up', followUpAt: EARLIER })).toEqual({ error: 'The follow-up time has to be in the future' });
    expect(plan(lead(), { status: 'follow_up', followUpAt: LATER })).toMatchObject({ plan: { nextFollowUpAt: LATER, followUpChanged: true } });
  });

  it('reschedules a follow-up without changing the status', () => {
    const cur = lead({ status: 'follow_up', nextFollowUpAt: LATER });
    const next = new Date('2026-12-28T05:00:00Z');
    expect(plan(cur, { status: 'follow_up', followUpAt: next })).toMatchObject({ plan: { statusChanged: false, followUpChanged: true } });
    expect(plan(cur, { status: 'follow_up' })).toEqual({ error: 'Nothing to change' });
    expect(plan(cur, { status: 'follow_up', followUpAt: null })).toEqual({ error: 'Pick when to follow up' });
  });

  it('clears the follow-up when the status moves on without a new one', () => {
    expect(plan(lead({ status: 'follow_up', nextFollowUpAt: LATER }), { status: 'interested' })).toMatchObject({
      plan: { nextFollowUpAt: null, followUpChanged: true },
    });
  });

  it('closes a lead only with a reason, and drops its follow-up', () => {
    expect(plan(lead(), { status: 'not_interested' })).toEqual({ error: 'Say why the lead is being closed' });
    expect(plan(lead(), { status: 'invalid', reason: '  ' })).toEqual({ error: 'Say why the lead is being closed' });
    expect(plan(lead(), { status: 'invalid', reason: 'Wrong number', followUpAt: LATER })).toEqual({ error: 'A closed lead has no follow-up' });
    expect(plan(lead({ status: 'follow_up', nextFollowUpAt: LATER }), { status: 'not_interested', reason: 'Has a job' })).toEqual({
      plan: { status: 'not_interested', nextFollowUpAt: null, closedReason: 'Has a job', statusChanged: true, followUpChanged: true },
    });
  });

  it('reopens a closed lead and forgets the reason', () => {
    expect(plan(lead({ status: 'not_interested', closedReason: 'Busy' }), { status: 'interested' })).toMatchObject({
      plan: { status: 'interested', closedReason: null },
    });
  });

  it('never sets Onboarded by hand, and never changes an onboarded lead', () => {
    expect(plan(lead(), { status: 'converted' })).toHaveProperty('error');
    expect(plan(lead({ status: 'converted' }), { status: 'contacted' })).toHaveProperty('error');
    expect(plan(lead({ status: 'converted' }), { status: 'converted', followUpAt: LATER }, true)).toHaveProperty('error');
    // Logging a call with an onboarded driver is still fine.
    expect(plan(lead({ status: 'converted' }), { status: 'converted' }, true)).toMatchObject({ plan: { statusChanged: false } });
  });

  it('does not send a worked lead back to New', () => {
    expect(plan(lead({ status: 'contacted' }), { status: 'new' })).toHaveProperty('error');
  });

  it('refuses unknown statuses', () => {
    expect(plan(lead(), { status: 'won' as never })).toEqual({ error: 'Unknown outreach status' });
  });
});

describe('outcomeError', () => {
  it('accepts outcomes of the channel only', () => {
    expect(outcomeError('call', 'no_answer')).toBeNull();
    expect(outcomeError('whatsapp', 'replied')).toBeNull();
    expect(outcomeError('call', 'replied')).toMatch(/Outcome must be one of/);
    expect(outcomeError('fax', 'sent')).toBe('Unknown contact channel');
  });
});

describe('parseLeadFilters', () => {
  it('reads paging, lists and filters', () => {
    expect(
      parseLeadFilters({ page: '3', limit: '20', status: 'new,follow_up', state: ['Kerala', 'Goa'], owner: 'me', followUp: 'due', stage: 'not_registered', sort: 'follow_up', joinedFrom: '2026-12-01' })
    ).toMatchObject({ offset: 40, limit: 20, statuses: ['new', 'follow_up'], states: ['Kerala', 'Goa'], owner: 'me', followUp: 'due', stage: 'not_registered', sort: 'follow_up', joinedFrom: '2026-12-01' });
  });

  it('caps the page size', () => {
    expect(parseLeadFilters({ limit: '5000' })).toMatchObject({ limit: 200, offset: 0 });
  });

  const bad: [Record<string, unknown>, string][] = [
    [{ status: 'won' }, 'Unknown outreach status'],
    [{ stage: 'done' }, 'Unknown signup stage'],
    [{ owner: 'bob' }, 'Unknown owner'],
    [{ followUp: 'soon' }, 'Unknown follow-up filter'],
    [{ sort: 'id; DROP TABLE x' }, 'Unknown sort'],
    [{ joinedFrom: '26/12/2026' }, 'Dates must be YYYY-MM-DD'],
  ];
  for (const [q, error] of bad) it(`refuses ${JSON.stringify(q)}`, () => expect(parseLeadFilters(q)).toEqual({ error }));
});
