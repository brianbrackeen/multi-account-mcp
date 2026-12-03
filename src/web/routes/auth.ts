import { Router } from 'express';
import { eq } from 'drizzle-orm';
import type { AppContext } from '../../app.js';
import { users } from '../../db/schema.js';
import { verifyPassword } from '../../auth/passwords.js';
import { verifyTotpCode } from '../../auth/totp.js';
import { decrypt } from '../../crypto/encryption.js';
import { consumeRecoveryCode } from '../../auth/recovery.js';
import { createRateLimiter } from '../../auth/middleware.js';
import { recordSecurityEvent } from '../../security/events.js';
import { RETURN_TO_TTL_MS } from '../../oauth/routes.js';

export function authRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config } = ctx;
  // 10 attempts / 15 min per IP across password, TOTP, and reauth endpoints.
  const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

  r.get('/login', (req, res) => {
    if (req.session.userId) return res.redirect('/');
    res.render('login.njk', { title: 'Sign in', error: null });
  });

  r.post('/login', async (req, res) => {
    if (!limiter.consume(`login:${req.ip}`)) {
      recordSecurityEvent(db, 'login_failed', req, undefined, { reason: 'rate_limited' });
      return res.status(429).render('login.njk', { title: 'Sign in', error: 'Too many attempts. Try again later.' });
    }
    const body = req.body as Record<string, string>;
    const username = (body.username ?? '').trim();
    const password = body.password ?? '';
    const user = db.select().from(users).where(eq(users.username, username)).get();
    const ok = user ? await verifyPassword(user.passwordHash, password) : false;
    if (!ok || !user) {
      recordSecurityEvent(db, 'login_failed', req, user?.id, { reason: 'bad_credentials' });
      return res.status(401).render('login.njk', { title: 'Sign in', error: 'Invalid username or password.' });
    }
    req.session.pendingUserId = user.id;
    res.redirect('/login/totp');
  });

  r.get('/login/totp', (req, res) => {
    if (!req.session.pendingUserId) return res.redirect('/login');
    res.render('login_totp.njk', { title: 'Two-factor code', error: null });
  });

  r.post('/login/totp', (req, res) => {
    const pendingId = req.session.pendingUserId;
    if (!pendingId) return res.redirect('/login');
    if (!limiter.consume(`totp:${req.ip}`)) {
      recordSecurityEvent(db, 'mfa_failed', req, pendingId, { reason: 'rate_limited' });
      return res.status(429).render('login_totp.njk', { title: 'Two-factor code', error: 'Too many attempts. Try again later.' });
    }
    const user = db.select().from(users).where(eq(users.id, pendingId)).get();
    if (!user?.totpSecretEnc || !user.totpConfirmedAt) return res.redirect('/login');

    const body = req.body as Record<string, string>;
    const code = (body.code ?? '').trim();
    const secret = decrypt(user.totpSecretEnc, config.encryptionKey);

    let verified = false;
    let usedRecovery = false;
    if (verifyTotpCode(secret, code)) {
      verified = true;
    } else if (consumeRecoveryCode(db, user.id, code)) {
      verified = true;
      usedRecovery = true;
    }

    if (!verified) {
      recordSecurityEvent(db, 'mfa_failed', req, user.id);
      return res.status(401).render('login_totp.njk', {
        title: 'Two-factor code',
        error: 'Invalid code. Enter a current authenticator code or a recovery code.',
      });
    }

    delete req.session.pendingUserId;
    // Survives the session regeneration below (e.g. an OAuth authorize URL).
    const saved = req.session.returnTo;
    const returnTo = saved && Date.now() - saved.at < RETURN_TO_TTL_MS ? saved.url : undefined;
    req.session.regenerate((err) => {
      if (err) return res.status(500).render('error.njk', { title: 'Error', message: 'Session error.' });
      req.session.userId = user.id;
      req.session.lastAuthAt = Date.now();
      limiter.reset(`login:${req.ip}`);
      limiter.reset(`totp:${req.ip}`);
      recordSecurityEvent(db, usedRecovery ? 'mfa_recovery_used' : 'login_succeeded', req, user.id);
      res.redirect(safeNext(returnTo));
    });
  });

  // Re-authentication gate for sensitive actions.
  r.get('/reauth', (req, res) => {
    if (!req.session.userId) return res.redirect('/login');
    res.render('reauth.njk', { title: 'Confirm it’s you', error: null, next: safeNext(req.query.next) });
  });

  r.post('/reauth', async (req, res) => {
    const userId = req.session.userId;
    if (!userId) return res.redirect('/login');
    const body = req.body as Record<string, string>;
    const next = safeNext(body.next);
    if (!limiter.consume(`reauth:${req.ip}`)) {
      recordSecurityEvent(db, 'reauth_failed', req, userId, { reason: 'rate_limited' });
      return res.status(429).render('reauth.njk', { title: 'Confirm it’s you', error: 'Too many attempts. Try again later.', next });
    }
    const user = db.select().from(users).where(eq(users.id, userId)).get();
    if (!user?.totpSecretEnc) return res.redirect('/login');
    const passwordOk = await verifyPassword(user.passwordHash, body.password ?? '');
    const codeOk = verifyTotpCode(decrypt(user.totpSecretEnc, config.encryptionKey), (body.code ?? '').trim());
    if (!passwordOk || !codeOk) {
      recordSecurityEvent(db, 'reauth_failed', req, userId);
      return res.status(401).render('reauth.njk', { title: 'Confirm it’s you', error: 'Password or code incorrect.', next });
    }
    req.session.lastAuthAt = Date.now();
    recordSecurityEvent(db, 'reauth_succeeded', req, userId);
    res.redirect(next);
  });

  r.post('/logout', (req, res) => {
    const userId = req.session.userId;
    req.session.destroy(() => {
      if (userId) {
        // Session is gone; record with a fresh insert using request context.
        recordSecurityEvent(db, 'logout', req, userId);
      }
      res.redirect('/login');
    });
  });

  return r;
}

// Only allow same-site relative redirect targets.
function safeNext(value: unknown): string {
  // Reject "//host" and "/\host": browsers treat both as protocol-relative.
  if (typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith('/\\')) {
    return value;
  }
  return '/';
}
