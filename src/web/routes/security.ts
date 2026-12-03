import { Router } from 'express';
import { eq, ne } from 'drizzle-orm';
import type { AppContext } from '../../app.js';
import { requireAuth, requireRecentAuth } from '../../auth/middleware.js';
import { regenerateRecoveryCodes, remainingRecoveryCodes } from '../../auth/recovery.js';
import { recentSecurityEvents, recordSecurityEvent } from '../../security/events.js';
import { users, sessions } from '../../db/schema.js';
import { hashPassword, verifyPassword, validatePasswordStrength } from '../../auth/passwords.js';
import { generateTotpSecret, totpQrDataUrl, verifyTotpCode } from '../../auth/totp.js';
import { encrypt, decrypt } from '../../crypto/encryption.js';

declare module 'express-session' {
  interface SessionData {
    // New TOTP secret (encrypted) staged during re-enrollment; the stored
    // secret keeps working until the new one is verified.
    reenrollTotpSecretEnc?: string;
  }
}

export function securityRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db } = ctx;

  r.get('/security', requireAuth, (req, res) => {
    const userId = req.session.userId!;
    const user = db.select().from(users).where(eq(users.id, userId)).get();
    const activeSessions = db.select({ sid: sessions.sid }).from(sessions).all();
    res.render('security.njk', {
      title: 'Security',
      mfaEnabled: Boolean(user?.totpConfirmedAt),
      recoveryRemaining: remainingRecoveryCodes(db, userId),
      sessionCount: activeSessions.length,
      events: recentSecurityEvents(db, 50),
      passwordError: (req.query.password_error as string) ?? null,
      notice: (req.query.notice as string) ?? null,
    });
  });

  r.post('/security/recovery/regenerate', requireAuth, requireRecentAuth, (req, res) => {
    const userId = req.session.userId!;
    const codes = regenerateRecoveryCodes(db, userId);
    recordSecurityEvent(db, 'recovery_codes_regenerated', req, userId);
    req.session.pendingRecoveryCodes = codes;
    res.redirect('/recovery-codes');
  });

  r.post('/security/sessions/logout-others', requireAuth, (req, res) => {
    const userId = req.session.userId!;
    db.delete(sessions).where(ne(sessions.sid, req.session.id)).run();
    recordSecurityEvent(db, 'other_sessions_logged_out', req, userId);
    res.redirect('/security?notice=Other+sessions+logged+out');
  });

  // Replace the authenticator (recent full auth required;
  // the old secret stays valid until the new one verifies — no lockout window).
  r.get('/security/totp', requireAuth, requireRecentAuth, async (req, res) => {
    const user = db.select().from(users).where(eq(users.id, req.session.userId!)).get();
    if (!user) return res.redirect('/login');
    if (!req.session.reenrollTotpSecretEnc) {
      req.session.reenrollTotpSecretEnc = encrypt(generateTotpSecret(), ctx.config.encryptionKey);
    }
    const secret = decrypt(req.session.reenrollTotpSecretEnc, ctx.config.encryptionKey);
    const qr = await totpQrDataUrl(secret, user.username);
    res.render('security_totp.njk', { title: 'Replace authenticator', qr, secret, error: null });
  });

  r.post('/security/totp', requireAuth, requireRecentAuth, async (req, res) => {
    const userId = req.session.userId!;
    const staged = req.session.reenrollTotpSecretEnc;
    if (!staged) return res.redirect('/security/totp');
    const secret = decrypt(staged, ctx.config.encryptionKey);
    const code = ((req.body as Record<string, string>).code ?? '').trim();
    if (!verifyTotpCode(secret, code)) {
      const user = db.select().from(users).where(eq(users.id, userId)).get();
      const qr = await totpQrDataUrl(secret, user?.username ?? 'owner');
      return res.status(400).render('security_totp.njk', {
        title: 'Replace authenticator',
        qr,
        secret,
        error: 'That code didn’t match. Scan the NEW QR code and enter the code your app shows now.',
      });
    }
    db.update(users)
      .set({ totpSecretEnc: staged, totpConfirmedAt: new Date(), updatedAt: new Date() })
      .where(eq(users.id, userId))
      .run();
    delete req.session.reenrollTotpSecretEnc;
    recordSecurityEvent(db, 'totp_reenrolled', req, userId);
    res.redirect('/security?notice=' + encodeURIComponent('Authenticator replaced. Your old authenticator entry no longer works — you can delete it.'));
  });

  r.post('/security/password', requireAuth, requireRecentAuth, async (req, res) => {
    const userId = req.session.userId!;
    const body = req.body as Record<string, string>;
    const user = db.select().from(users).where(eq(users.id, userId)).get();
    if (!user) return res.redirect('/login');

    if (!(await verifyPassword(user.passwordHash, body.current_password ?? ''))) {
      return res.redirect('/security?password_error=' + encodeURIComponent('Current password is incorrect.'));
    }
    const newPassword = body.new_password ?? '';
    if (newPassword !== (body.new_password_confirm ?? '')) {
      return res.redirect('/security?password_error=' + encodeURIComponent('New passwords do not match.'));
    }
    const strengthError = validatePasswordStrength(newPassword);
    if (strengthError) {
      return res.redirect('/security?password_error=' + encodeURIComponent(strengthError));
    }

    db.update(users)
      .set({ passwordHash: await hashPassword(newPassword), updatedAt: new Date() })
      .where(eq(users.id, userId))
      .run();
    recordSecurityEvent(db, 'password_changed', req, userId);
    res.redirect('/security?notice=Password+changed');
  });

  return r;
}
