import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { getSetupState } from '../owner.js';
import { hashPassword, validatePasswordStrength } from '../../auth/passwords.js';
import { generateTotpSecret, totpQrDataUrl, verifyTotpCode } from '../../auth/totp.js';
import { encrypt, decrypt } from '../../crypto/encryption.js';
import { regenerateRecoveryCodes } from '../../auth/recovery.js';
import { users, settings } from '../../db/schema.js';
import { recordSecurityEvent } from '../../security/events.js';

declare module 'express-session' {
  interface SessionData {
    setupAccount?: { username: string; email: string; passwordHash: string };
    // One-time display of freshly generated recovery codes (setup + regenerate).
    pendingRecoveryCodes?: string[];
  }
}

export function setupRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config } = ctx;

  // Once setup has completed, every /setup route is a hard 404.
  r.use('/setup', (req, res, next) => {
    if (getSetupState(db) === 'complete') {
      return res.status(404).render('error.njk', { title: 'Not found', message: 'Page not found.' });
    }
    next();
  });

  r.get('/setup', (req, res) => {
    res.render('setup_account.njk', { title: 'Set up your server', values: {}, error: null });
  });

  r.post('/setup/account', async (req, res) => {
    const body = req.body as Record<string, string>;
    const username = (body.username ?? '').trim();
    const email = (body.email ?? '').trim();
    const password = body.password ?? '';
    const confirm = body.password_confirm ?? '';

    let error: string | null = null;
    if (!/^[a-zA-Z0-9_.-]{3,64}$/.test(username)) {
      error = 'Username must be 3–64 characters (letters, numbers, dot, dash, underscore).';
    } else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      error = 'Enter a valid email address.';
    } else if (password !== confirm) {
      error = 'Passwords do not match.';
    } else {
      error = validatePasswordStrength(password);
    }
    if (error) {
      return res.status(400).render('setup_account.njk', {
        title: 'Set up your server',
        values: { username, email },
        error,
      });
    }

    req.session.setupAccount = { username, email, passwordHash: await hashPassword(password) };
    res.redirect('/setup/totp');
  });

  r.get('/setup/totp', async (req, res) => {
    if (!req.session.setupAccount) return res.redirect('/setup');
    if (!req.session.setupTotpSecretEnc) {
      req.session.setupTotpSecretEnc = encrypt(generateTotpSecret(), config.encryptionKey);
    }
    const secret = decrypt(req.session.setupTotpSecretEnc, config.encryptionKey);
    const qr = await totpQrDataUrl(secret, req.session.setupAccount.username);
    res.render('setup_totp.njk', { title: 'Enroll authenticator', qr, secret, error: null });
  });

  r.post('/setup/totp', async (req, res) => {
    const staged = req.session.setupAccount;
    const secretEnc = req.session.setupTotpSecretEnc;
    if (!staged || !secretEnc) return res.redirect('/setup');
    const secret = decrypt(secretEnc, config.encryptionKey);
    const code = ((req.body as Record<string, string>).code ?? '').trim();

    if (!verifyTotpCode(secret, code)) {
      const qr = await totpQrDataUrl(secret, staged.username);
      return res.status(400).render('setup_totp.njk', {
        title: 'Enroll authenticator',
        qr,
        secret,
        error: 'That code didn’t match. Check your authenticator app and try again.',
      });
    }

    // Everything verified: create the fully-enrolled owner atomically and
    // permanently close the wizard.
    const now = new Date();
    let userId = 0;
    db.transaction((tx) => {
      const inserted = tx
        .insert(users)
        .values({
          username: staged.username,
          email: staged.email,
          passwordHash: staged.passwordHash,
          totpSecretEnc: secretEnc,
          totpConfirmedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: users.id })
        .get();
      userId = inserted.id;
      tx.insert(settings)
        .values({ key: 'setup_completed', value: '1' })
        .onConflictDoUpdate({ target: settings.key, set: { value: '1' } })
        .run();
    });
    const codes = regenerateRecoveryCodes(db, userId);

    recordSecurityEvent(db, 'setup_completed', req, userId);
    delete req.session.setupAccount;
    delete req.session.setupTotpSecretEnc;

    req.session.regenerate((err) => {
      if (err) return res.status(500).render('error.njk', { title: 'Error', message: 'Session error.' });
      req.session.userId = userId;
      req.session.lastAuthAt = Date.now();
      req.session.pendingRecoveryCodes = codes;
      res.redirect('/recovery-codes');
    });
  });

  // One-time recovery code display, shared by setup and regeneration.
  r.get('/recovery-codes', (req, res) => {
    if (!req.session.userId || !req.session.pendingRecoveryCodes) return res.redirect('/');
    res.render('recovery_codes.njk', {
      title: 'Save your recovery codes',
      codes: req.session.pendingRecoveryCodes,
    });
  });

  r.post('/recovery-codes/ack', (req, res) => {
    delete req.session.pendingRecoveryCodes;
    res.redirect('/');
  });

  return r;
}
