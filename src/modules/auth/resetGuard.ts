import { getRedisClient } from '../../shared/redis';
import { logger } from '../../shared/logger';

/**
 * Limits for the password reset code:
 *  - a new code is emailed at most once a minute per account
 *  - after MAX_FAILS wrong guesses the code stops working and a new one is needed
 * Uses Redis so limits hold across instances; falls back to memory if Redis is down.
 */
export const RESEND_COOLDOWN_SECONDS = 60;
export const MAX_FAILS = 5;
const FAIL_WINDOW_SECONDS = 15 * 60;

const memory = new Map<string, { value: number; expires: number }>();
const key = (kind: 'fail' | 'sent', email: string) => `admin:pwreset:${kind}:${email.trim().toLowerCase()}`;

const redis = () => {
  try {
    const client = getRedisClient();
    return client.status === 'ready' ? client : null;
  } catch {
    return null;
  }
};

const memGet = (k: string) => {
  const v = memory.get(k);
  if (!v) return 0;
  if (v.expires < Date.now()) {
    memory.delete(k);
    return 0;
  }
  return v.value;
};

async function incr(k: string, ttl: number): Promise<number> {
  const r = redis();
  if (r) {
    try {
      const n = await r.incr(k);
      if (n === 1) await r.expire(k, ttl);
      return n;
    } catch (err) {
      logger.warn(`Reset guard Redis error: ${(err as Error).message}`);
    }
  }
  const n = memGet(k) + 1;
  memory.set(k, { value: n, expires: Date.now() + ttl * 1000 });
  return n;
}

async function clear(k: string) {
  memory.delete(k);
  const r = redis();
  if (r) await r.del(k).catch(() => undefined);
}

export const ResetGuard = {
  /** True when a code was already sent in the last minute. Marks this send otherwise. */
  async recentlySent(email: string): Promise<boolean> {
    const k = key('sent', email);
    const r = redis();
    if (r) {
      try {
        const ok = await r.set(k, '1', 'EX', RESEND_COOLDOWN_SECONDS, 'NX');
        return ok === null;
      } catch (err) {
        logger.warn(`Reset guard Redis error: ${(err as Error).message}`);
      }
    }
    if (memGet(k)) return true;
    memory.set(k, { value: 1, expires: Date.now() + RESEND_COOLDOWN_SECONDS * 1000 });
    return false;
  },

  /** Records a wrong code; returns how many tries are left (0 = the code is now void). */
  async fail(email: string): Promise<number> {
    const n = await incr(key('fail', email), FAIL_WINDOW_SECONDS);
    return Math.max(0, MAX_FAILS - n);
  },

  async locked(email: string): Promise<boolean> {
    const k = key('fail', email);
    const r = redis();
    if (r) {
      try {
        return Number((await r.get(k)) || 0) >= MAX_FAILS;
      } catch {
        // fall through to memory
      }
    }
    return memGet(k) >= MAX_FAILS;
  },

  /** A fresh code was issued, or the password was reset. */
  async reset(email: string) {
    await clear(key('fail', email));
  },
};
