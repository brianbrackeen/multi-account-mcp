import crypto from 'node:crypto';
import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { requireAuth, requireRecentAuth } from '../../auth/middleware.js';
import { getProviderCredentials } from '../../providers/credentials.js';
import {
  googleAuthUrl,
  exchangeCode as googleExchange,
  fetchIdentity as googleIdentity,
  revokeToken as googleRevoke,
  scopesForCapabilities,
} from '../../providers/google/oauth.js';
import {
  microsoftAuthUrl,
  exchangeCode as microsoftExchange,
  resolveIdentity as microsoftIdentity,
  microsoftScopesForCapabilities,
} from '../../providers/microsoft/oauth.js';
import {
  connectionEmail,
  disconnectLocally,
  getConnection,
  listConnections,
  renameAlias,
  upsertConnection,
  MAIL_CAPABILITIES,
  type MailCapability,
} from '../../connections/service.js';
import { mailProviderFor } from '../../providers/registry.js';
import { decrypt } from '../../crypto/encryption.js';
import { recordSecurityEvent } from '../../security/events.js';
import { ProviderError } from '../../providers/types.js';

declare module 'express-session' {
  interface SessionData {
    oauthState?: {
      provider: 'google' | 'microsoft';
      state: string;
      createdAt: number;
    };
  }
}

const STATE_TTL_MS = 10 * 60 * 1000;

function parseCapabilities(body: Record<string, string>): { mail: MailCapability[]; calendar: string[]; drive: string[] } {
  const mail = MAIL_CAPABILITIES.filter((c) => body[`cap_${c}`] === 'on');
  if (!mail.includes('read')) mail.unshift('read'); // read is the floor
  const calendar: string[] = [];
  if (body.cap_calendar_read === 'on') calendar.push('read');
  if (body.cap_calendar_write === 'on') calendar.push('read', 'write');
  const drive: string[] = [];
  if (body.cap_drive_read === 'on') drive.push('read');
  return { mail, calendar: [...new Set(calendar)], drive };
}

export function accountsRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config, fetchFn } = ctx;

  r.get('/accounts', requireAuth, (req, res) => {
    const rows = listConnections(db).map((c) => ({
      ...c,
      email: c.status === 'disconnected' ? '(disconnected)' : safeEmail(c.emailEnc),
      services: JSON.parse(c.services) as string[],
      mailCapabilities: JSON.parse(c.mailCapabilities) as string[],
    }));
    res.render('accounts.njk', {
      title: 'Accounts',
      accounts: rows,
      googleConfigured: Boolean(getProviderCredentials(db, config.encryptionKey, 'google')),
      microsoftConfigured: Boolean(getProviderCredentials(db, config.encryptionKey, 'microsoft')),
      notice: (req.query.notice as string) ?? null,
      error: (req.query.error as string) ?? null,
    });

    function safeEmail(emailEnc: string): string {
      try {
        return decrypt(emailEnc, config.encryptionKey);
      } catch {
        return '(unreadable)';
      }
    }
  });

  // ---- Google ----

  r.post('/accounts/google/connect', requireAuth, (req, res) => {
    const creds = getProviderCredentials(db, config.encryptionKey, 'google');
    if (!creds) return res.redirect('/settings?error=' + encodeURIComponent('Configure the Google OAuth app first.'));
    const caps = parseCapabilities(req.body as Record<string, string>);
    const state = crypto.randomBytes(24).toString('base64url');
    req.session.oauthState = { provider: 'google', state, createdAt: Date.now() };
    res.redirect(
      googleAuthUrl({
        clientId: creds.clientId,
        redirectUri: `${config.APP_URL}/oauth/google/callback`,
        scopes: scopesForCapabilities(caps),
        state,
      }),
    );
  });

  r.get('/oauth/google/callback', requireAuth, async (req, res) => {
    const saved = req.session.oauthState;
    delete req.session.oauthState;
    const state = req.query.state as string | undefined;
    const code = req.query.code as string | undefined;
    if (!saved || saved.provider !== 'google' || !state || state !== saved.state || Date.now() - saved.createdAt > STATE_TTL_MS) {
      return res.redirect('/accounts?error=' + encodeURIComponent('OAuth state mismatch — try connecting again.'));
    }
    if (!code) {
      return res.redirect('/accounts?error=' + encodeURIComponent(`Google authorization was cancelled (${String(req.query.error ?? 'no code')}).`));
    }
    const creds = getProviderCredentials(db, config.encryptionKey, 'google');
    if (!creds) return res.redirect('/settings');
    try {
      const tokens = await googleExchange(fetchFn, {
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        redirectUri: `${config.APP_URL}/oauth/google/callback`,
        code,
      });
      const identity = await googleIdentity(fetchFn, tokens.accessToken);
      const { connection, isNew } = upsertConnection(db, config.encryptionKey, {
        provider: 'google',
        providerAccountId: identity.sub,
        email: identity.email,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        grantedScopes: tokens.scope,
      });
      recordSecurityEvent(db, isNew ? 'account_connected' : 'account_reconnected', req, req.session.userId, {
        provider: 'google',
        connection_id: connection.id,
      });
      res.redirect(
        isNew
          ? `/accounts/${connection.id}/alias?new=1`
          : '/accounts?notice=' + encodeURIComponent(`Reconnected ${connection.alias}.`),
      );
    } catch (err) {
      const msg = err instanceof ProviderError ? err.message : 'Connection failed.';
      res.redirect('/accounts?error=' + encodeURIComponent(msg));
    }
  });

  // ---- Microsoft ----

  r.post('/accounts/microsoft/connect', requireAuth, (req, res) => {
    const creds = getProviderCredentials(db, config.encryptionKey, 'microsoft');
    if (!creds) return res.redirect('/settings?error=' + encodeURIComponent('Configure the Microsoft OAuth app first.'));
    const caps = parseCapabilities(req.body as Record<string, string>);
    const state = crypto.randomBytes(24).toString('base64url');
    req.session.oauthState = { provider: 'microsoft', state, createdAt: Date.now() };
    res.redirect(
      microsoftAuthUrl({
        clientId: creds.clientId,
        redirectUri: `${config.APP_URL}/oauth/microsoft/callback`,
        scopes: microsoftScopesForCapabilities(caps),
        state,
        tenant: creds.config.tenant ?? 'common',
      }),
    );
  });

  r.get('/oauth/microsoft/callback', requireAuth, async (req, res) => {
    const saved = req.session.oauthState;
    delete req.session.oauthState;
    const state = req.query.state as string | undefined;
    const code = req.query.code as string | undefined;
    if (!saved || saved.provider !== 'microsoft' || !state || state !== saved.state || Date.now() - saved.createdAt > STATE_TTL_MS) {
      return res.redirect('/accounts?error=' + encodeURIComponent('OAuth state mismatch — try connecting again.'));
    }
    if (!code) {
      return res.redirect('/accounts?error=' + encodeURIComponent(`Microsoft authorization was cancelled (${String(req.query.error ?? 'no code')}).`));
    }
    const creds = getProviderCredentials(db, config.encryptionKey, 'microsoft');
    if (!creds) return res.redirect('/settings');
    try {
      const tokens = await microsoftExchange(fetchFn, {
        clientId: creds.clientId,
        clientSecret: creds.clientSecret,
        redirectUri: `${config.APP_URL}/oauth/microsoft/callback`,
        code,
        tenant: creds.config.tenant ?? 'common',
      });
      const identity = await microsoftIdentity(fetchFn, tokens);
      const { connection, isNew } = upsertConnection(db, config.encryptionKey, {
        provider: 'microsoft',
        providerAccountId: identity.id,
        email: identity.email,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresIn: tokens.expiresIn,
        grantedScopes: tokens.scope,
      });
      recordSecurityEvent(db, isNew ? 'account_connected' : 'account_reconnected', req, req.session.userId, {
        provider: 'microsoft',
        connection_id: connection.id,
      });
      res.redirect(
        isNew
          ? `/accounts/${connection.id}/alias?new=1`
          : '/accounts?notice=' + encodeURIComponent(`Reconnected ${connection.alias}.`),
      );
    } catch (err) {
      const msg = err instanceof ProviderError ? err.message : 'Connection failed.';
      res.redirect('/accounts?error=' + encodeURIComponent(msg));
    }
  });

  // ---- Shared account management ----

  r.get('/accounts/:id/alias', requireAuth, (req, res) => {
    const conn = getConnection(db, Number(req.params.id));
    if (!conn) return res.redirect('/accounts');
    res.render('account_alias.njk', {
      title: 'Name this account',
      account: conn,
      email: connectionEmail(config.encryptionKey, conn),
      isNew: req.query.new === '1',
      error: null,
    });
  });

  r.post('/accounts/:id/alias', requireAuth, (req, res) => {
    const conn = getConnection(db, Number(req.params.id));
    if (!conn) return res.redirect('/accounts');
    const alias = ((req.body as Record<string, string>).alias ?? '').trim().toLowerCase();
    const error = renameAlias(db, conn.id, alias);
    if (error) {
      return res.status(400).render('account_alias.njk', {
        title: 'Name this account',
        account: conn,
        email: connectionEmail(config.encryptionKey, conn),
        isNew: false,
        error,
      });
    }
    res.redirect('/accounts?notice=' + encodeURIComponent(`Saved alias "${alias}".`));
  });

  r.post('/accounts/:id/test', requireAuth, async (req, res) => {
    const conn = getConnection(db, Number(req.params.id));
    if (!conn) return res.redirect('/accounts');
    try {
      const provider = mailProviderFor(db, config.encryptionKey, fetchFn, conn);
      await provider.search({ limit: 1 });
      res.redirect('/accounts?notice=' + encodeURIComponent(`${conn.alias}: connection OK.`));
    } catch (err) {
      const msg = err instanceof ProviderError ? err.message : 'Test failed.';
      res.redirect('/accounts?error=' + encodeURIComponent(`${conn.alias}: ${msg}`));
    }
  });

  r.post('/accounts/:id/disconnect', requireAuth, requireRecentAuth, async (req, res) => {
    const conn = getConnection(db, Number(req.params.id));
    if (!conn) return res.redirect('/accounts');
    if (conn.provider === 'google' && conn.refreshTokenEnc) {
      try {
        await googleRevoke(fetchFn, decrypt(conn.refreshTokenEnc, config.encryptionKey));
      } catch {
        // best effort
      }
    }
    disconnectLocally(db, config.encryptionKey, conn.id);
    recordSecurityEvent(db, 'account_disconnected', req, req.session.userId, {
      provider: conn.provider,
      connection_id: conn.id,
    });
    res.redirect('/accounts?notice=' + encodeURIComponent(`Disconnected ${conn.alias}.`));
  });

  return r;
}
