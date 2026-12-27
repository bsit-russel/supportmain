import type { NextFunction, Request, Response } from 'express';

/**
 * Limits per visitor address. Like fail2ban inside the app:
 * an address that fails to sign in too often is refused for a while. The limits on everything
 * else are generous, because a whole office often shares one address. Kept in memory: there
 * is one API process, and a restart simply forgets. The account lockout is separate and stays.
 */

export interface Limit {
  /** How many are allowed within the window. */
  max: number;
  windowMs: number;
}

export interface Limits {
  /** Wrong passwords and codes: only refused attempts count. */
  failures: Limit;
  /** Every sign-in style request, so a burst sent all at once can't slip through. */
  signIn: Limit;
  /** Emails asking for a password reset, which always answer the same way. */
  reset: Limit;
  /** Everything else. */
  all: Limit;
}

const MINUTE = 60_000;

export const LIMITS: Limits = {
  failures: { max: 20, windowMs: 10 * MINUTE },
  signIn: { max: 120, windowMs: MINUTE },
  reset: { max: 10, windowMs: 15 * MINUTE },
  all: { max: 3000, windowMs: MINUTE },
};

/** POSTs that try a password, a code or a one-time link without being signed in. */
const SIGN_IN = new Set([
  '/auth/login',
  '/auth/mfa/verify',
  '/auth/mfa/setup/confirm',
  '/auth/password-reset/check',
  '/auth/password-reset/complete',
  '/setup',
  '/desktop/pair',
]);
const RESET = '/auth/password-reset';

class Counter {
  private readonly seen = new Map<string, { count: number; until: number }>();

  constructor(private readonly limit: Limit) {}

  /** Seconds to wait if this address is over the limit, else 0. */
  wait(key: string, now: number): number {
    const entry = this.seen.get(key);
    if (!entry || entry.until <= now || entry.count < this.limit.max) return 0;
    return Math.ceil((entry.until - now) / 1000);
  }

  add(key: string, now: number): void {
    const entry = this.seen.get(key);
    if (entry && entry.until > now) entry.count += 1;
    else this.seen.set(key, { count: 1, until: now + this.limit.windowMs });
  }

  sweep(now: number): void {
    for (const [key, entry] of this.seen) if (entry.until <= now) this.seen.delete(key);
  }
}

/** An IPv6 visitor has a whole /64 to pick addresses from, so that counts as one. */
export function addressKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  if (ip.startsWith('::ffff:') && ip.includes('.')) return ip.slice(7);
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'),
          ...right,
        ];
  return groups.slice(0, 4).join(':');
}

export function rateLimit(limits: Limits = LIMITS, clock: () => number = Date.now) {
  const failures = new Counter(limits.failures);
  const signIn = new Counter(limits.signIn);
  const reset = new Counter(limits.reset);
  const all = new Counter(limits.all);
  let swept = clock();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = clock();
    if (now - swept > MINUTE) {
      swept = now;
      for (const counter of [failures, signIn, reset, all]) counter.sweep(now);
    }
    // The health check must answer however busy the desk is.
    const path = req.path.toLowerCase().replace(/\/+$/, '') || '/';
    if (path === '/health') return next();
    const key = addressKey(req.ip ?? '');
    const attempt = req.method === 'POST' && SIGN_IN.has(path);
    const mail = req.method === 'POST' && path === RESET;
    const counters = [all, ...(attempt ? [signIn] : []), ...(mail ? [reset] : [])];
    const wait = Math.max(
      ...counters.map((c) => c.wait(key, now)),
      attempt ? failures.wait(key, now) : 0,
    );
    if (wait > 0) {
      res.setHeader('Retry-After', String(wait));
      const minutes = Math.ceil(wait / 60);
      res.status(429).json({
        statusCode: 429,
        error: 'Too Many Requests',
        message: `Too many tries from your network. Try again in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}.`,
      });
      return;
    }
    for (const counter of counters) counter.add(key, now);
    if (attempt) {
      res.on('finish', () => {
        if (res.statusCode >= 400 && res.statusCode < 500) failures.add(key, clock());
      });
    }
    next();
  };
}
