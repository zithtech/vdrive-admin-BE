// src/shared/monitoring.ts
/**
 * Error tracking (Sentry). Off unless SENTRY_DSN is set: without it the SDK is never
 * loaded and every function here does nothing.
 *
 * Only server faults (5xx) and crashes are reported. Privacy: no headers, cookies, bodies,
 * query strings or user details are sent; a report carries method, route, status and stack.
 */
import type * as SentryNode from '@sentry/node';
import type { ErrorEvent } from '@sentry/node';

let sentry: typeof SentryNode | null = null;

/** Removes the query string and fragment from a URL. */
export const stripQuery = (url: string) => url.split(/[?#]/)[0];

export function scrubEvent(event: ErrorEvent): ErrorEvent {
  if (event.request) {
    delete event.request.headers;
    delete event.request.cookies;
    delete event.request.data;
    delete event.request.query_string;
    delete event.request.env;
    if (event.request.url) event.request.url = stripQuery(event.request.url);
  }
  delete event.user;
  if (event.breadcrumbs) {
    // Console/log breadcrumbs can contain payloads, phone numbers or emails.
    event.breadcrumbs = event.breadcrumbs.filter((b) => b.category !== 'console');
  }
  return event;
}

/** Call once, as early as possible at start-up. */
export function initMonitoring(service: string) {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn || sentry) return;
  // Loaded only when configured, so the SDK costs nothing otherwise.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod: typeof SentryNode = require('@sentry/node');
  mod.init({
    dsn,
    environment: process.env.SENTRY_ENV || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE,
    serverName: service,
    tracesSampleRate: 0,
    // server.ts keeps the process alive on these and reports them itself.
    integrations: (defaults) =>
      defaults.filter((i) => i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection'),
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      stackFrameVariables: false,
    },
    beforeSend: scrubEvent,
  });
  mod.setTag('service', service);
  sentry = mod;
}

/** Report a caught error. `context` must not contain personal data. */
export function reportError(error: unknown, context?: Record<string, string | number>) {
  if (!sentry) return;
  sentry.captureException(error, context ? { tags: context } : undefined);
}

/** Send pending reports before the process exits (no-op when off). */
export async function flushMonitoring(timeoutMs = 2000) {
  if (sentry) await sentry.flush(timeoutMs);
}
