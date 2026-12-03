import type { NextFunction, Request, Response } from 'express';
import crypto from 'node:crypto';

export const RECENT_AUTH_WINDOW_MS = 15 * 60 * 1000;

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.session.userId) return next();
  res.redirect('/login');
}

// Sensitive actions (regenerate recovery codes, future: disconnect accounts,
// regenerate MCP credentials) require a recent full authentication.
export function requireRecentAuth(req: Request, res: Response, next: NextFunction): void {
  const last = req.session.lastAuthAt ?? 0;
  if (Date.now() - last <= RECENT_AUTH_WINDOW_MS) return next();
  res.redirect(`/reauth?next=${encodeURIComponent(req.originalUrl)}`);
}

// CSRF: per-session token, required on every mutating request.
export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString('base64url');
  }
  res.locals.csrfToken = req.session.csrfToken;
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const submitted = (req.body as Record<string, unknown> | undefined)?.['_csrf'];
  if (typeof submitted === 'string' && timingSafeEqualStr(submitted, req.session.csrfToken)) {
    return next();
  }
  res.status(403).send('Invalid CSRF token');
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Fixed-window in-memory rate limiter. Single-process by design; state
// resets on restart, which is acceptable for login brute-force protection
// on a personal server.
export function createRateLimiter(opts: { windowMs: number; max: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt < now) hits.delete(k);
  }, opts.windowMs).unref();

  return {
    consume(key: string): boolean {
      const now = Date.now();
      const entry = hits.get(key);
      if (!entry || entry.resetAt < now) {
        hits.set(key, { count: 1, resetAt: now + opts.windowMs });
        return true;
      }
      entry.count += 1;
      return entry.count <= opts.max;
    },
    reset(key: string): void {
      hits.delete(key);
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
