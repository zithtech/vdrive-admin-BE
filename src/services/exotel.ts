import axios from 'axios';
import crypto from 'crypto';
import config from '../config';

/**
 * Exotel click-to-call for the support call desk.
 * Off until EXOTEL_SID, EXOTEL_API_KEY, EXOTEL_API_TOKEN and EXOTEL_CALLER_ID are set.
 *
 * Connect API: Exotel rings the agent's phone first, then connects the customer,
 * showing the ExoPhone as caller ID. The terminal status is posted to our webhook.
 */

const { exotel } = config;

export const isExotelConfigured = () => !!(exotel.sid && exotel.apiKey && exotel.apiToken && exotel.callerId);
export const isExotelWebhookReady = () => !!exotel.webhookToken;

/** Timing-safe check of the ?token= on webhook calls. */
export const checkWebhookToken = (token: unknown) => {
  if (!exotel.webhookToken || typeof token !== 'string') return false;
  const a = Buffer.from(token);
  const b = Buffer.from(exotel.webhookToken);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Last 10 digits (Indian mobile) for matching, regardless of +91 / 0 prefixes. */
export const last10 = (phone: string) => phone.replace(/\D/g, '').slice(-10);

/** E.164 for Exotel: 10-digit numbers are treated as Indian. */
export const toE164 = (phone: string) => {
  const digits = phone.replace(/\D/g, '');
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) return `+91${digits.slice(1)}`;
  return `+${digits}`;
};

export const statusCallbackUrl = () => {
  const base = exotel.publicBaseUrl.replace(/\/+$/, '');
  if (!base || !exotel.webhookToken) return null;
  return `${base}/api/telephony/exotel/status?token=${encodeURIComponent(exotel.webhookToken)}`;
};

export class ExotelError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

const auth = () => ({ username: exotel.apiKey, password: exotel.apiToken });

/** Places an agent → customer call. Returns Exotel's Call Sid. */
export async function connectCall(opts: { agentPhone: string; customerPhone: string; customField?: string }) {
  if (!isExotelConfigured()) throw new ExotelError('Calling through Exotel is not set up', 503);
  const params = new URLSearchParams({
    From: toE164(opts.agentPhone),
    To: toE164(opts.customerPhone),
    CallerId: exotel.callerId,
    CallType: 'trans',
    TimeOut: '40',
    TimeLimit: '3600',
    Record: exotel.record ? 'true' : 'false',
  });
  const cb = statusCallbackUrl();
  if (cb) {
    params.append('StatusCallback', cb);
    params.append('StatusCallbackEvents[0]', 'terminal');
    params.append('StatusCallbackContentType', 'application/json');
  }
  if (opts.customField) params.append('CustomField', opts.customField);

  try {
    const { data } = await axios.post(`https://${exotel.subdomain}/v1/Accounts/${exotel.sid}/Calls/connect.json`, params.toString(), {
      auth: auth(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 15000,
    });
    const sid: string | undefined = data?.Call?.Sid;
    if (!sid) throw new ExotelError('Exotel did not return a call id');
    return { sid, status: (data?.Call?.Status as string) || 'queued' };
  } catch (err) {
    if (err instanceof ExotelError) throw err;
    const e = err as { response?: { status?: number; data?: { RestException?: { Message?: string } } }; message?: string };
    const msg = e.response?.data?.RestException?.Message || e.message || 'Exotel request failed';
    throw new ExotelError(`Exotel: ${msg}`, e.response?.status === 401 || e.response?.status === 403 ? 503 : 502);
  }
}

/** Downloads a recording. Credentials are sent only to Exotel's own hosts. */
export async function fetchRecording(url: string) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new ExotelError('Recording link is not https', 400);
  const exotelHost = /(^|\.)exotel\.(com|in)$/.test(parsed.hostname);
  return axios.get(url, {
    responseType: 'stream',
    timeout: 30000,
    maxRedirects: 3,
    ...(exotelHost && isExotelConfigured() ? { auth: auth() } : {}),
  });
}

/** Statuses Exotel uses for a call or a leg. */
export type ExotelStatus = 'completed' | 'failed' | 'busy' | 'no-answer' | 'canceled' | 'in-progress' | 'ringing' | 'queued' | string;

interface Leg {
  Status?: string;
  OnCallDuration?: number | string;
}

/**
 * Reads a terminal status callback for an agent → customer call.
 * Leg 1 is the agent, leg 2 the customer.
 */
export function readOutboundResult(body: Record<string, unknown>) {
  const status = String(body.Status || '').toLowerCase();
  const talk = Number(body.ConversationDuration || 0) || 0;
  const legs = (Array.isArray(body.Legs) ? body.Legs : []) as Leg[];
  const agentLeg = legs[0]?.Status?.toLowerCase();
  const customerLeg = legs[1]?.Status?.toLowerCase();
  const recordingUrl = typeof body.RecordingUrl === 'string' && body.RecordingUrl ? body.RecordingUrl : null;

  let result: 'connected' | 'agent_missed' | 'busy' | 'no_answer';
  if (talk > 0 || (status === 'completed' && customerLeg === 'completed')) result = 'connected';
  else if (agentLeg && agentLeg !== 'completed') result = 'agent_missed';
  else if (customerLeg === 'busy' || status === 'busy') result = 'busy';
  else result = 'no_answer';

  return { status: status || 'unknown', result, durationSeconds: talk || null, recordingUrl };
}
