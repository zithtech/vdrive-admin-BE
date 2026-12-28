import type { ErrorEvent } from '@sentry/node';
import { flushMonitoring, initMonitoring, reportError, scrubEvent, stripQuery } from '../shared/monitoring';

describe('monitoring', () => {
  it('strips query strings and fragments', () => {
    expect(stripQuery('/api/auth/reset-password?email=a@b.c#x')).toBe('/api/auth/reset-password');
  });

  it('drops headers, cookies, bodies, env, the user and console breadcrumbs', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        url: 'https://api.test/api/drivers?phone=9000000001',
        method: 'POST',
        headers: { authorization: 'Bearer secret' },
        cookies: { refreshToken: 'secret' },
        data: { password: 'Hunter2!' },
        query_string: 'phone=9000000001',
        env: { REMOTE_ADDR: '1.2.3.4' },
      },
      user: { id: 'u1', email: 'asha@t2drive.test' },
      breadcrumbs: [
        { category: 'console', message: 'payload phone 9000000001' },
        { category: 'http', data: { method: 'GET' } },
      ],
    } as ErrorEvent);
    expect(event.request).toEqual({ url: 'https://api.test/api/drivers', method: 'POST' });
    expect(event.user).toBeUndefined();
    expect(event.breadcrumbs).toEqual([{ category: 'http', data: { method: 'GET' } }]);
    expect(JSON.stringify(event)).not.toMatch(/secret|Hunter2|asha|9000000001|1\.2\.3\.4/);
  });

  it('is off without SENTRY_DSN', async () => {
    delete process.env.SENTRY_DSN;
    initMonitoring('test');
    expect(() => reportError(new Error('boom'), { status: 500 })).not.toThrow();
    await expect(flushMonitoring()).resolves.toBeUndefined();
  });
});
