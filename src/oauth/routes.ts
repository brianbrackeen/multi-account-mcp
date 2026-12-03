import crypto from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { revocationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import type { AppContext } from '../app.js';
import { createRateLimiter, requireAuth, RECENT_AUTH_WINDOW_MS } from '../auth/middleware.js';
import { ALL_PERMISSIONS, OAUTH_DEFAULT_PERMISSIONS, PERMISSION_LABELS, isPermission, type Permission } from '../mcp/permissions.js';
import { revokeMcpClient } from '../mcp/clients.js';
import { activeConnections, connectionEmail } from '../connections/service.js';
import { recordSecurityEvent } from '../security/events.js';
import type { ClientResolver } from './client-metadata.js';
import { GatewayOAuthProvider } from './provider.js';
import { activeGrantsForClient, createGrant, issueCode, parseScope } from './service.js';
import { isAcceptedResource, issuerUrl, protectedResourceMetadataUrl, resourceUrl } from './urls.js';

const PENDING_TTL_MS = 10 * 60 * 1000;
// No "never": a refresh chain must end, so grants always expire.
const EXPIRY_CHOICES = ['30', '90', '365'] as const;
export const RETURN_TO_TTL_MS = 10 * 60 * 1000;

interface PendingAuthorization {
  id: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | undefined;
  grantable: Permission[];
  authorizeUrl: string;
  createdAt: number;
}

declare module 'express-session' {
  interface SessionData {
    // Where to continue after login (set by the OAuth authorize endpoint);
    // ignored once older than RETURN_TO_TTL_MS.
    returnTo?: { url: string; at: number };
    // The authorization request awaiting the owner's consent decision.
    oauthPending?: PendingAuthorization;
  }
}

// ---- JSON API surface: metadata, token, revocation (no cookies) ----

export function oauthApiRoutes(ctx: AppContext, resolver: ClientResolver): Router {
  const r = Router();
  const { config } = ctx;
  const provider = new GatewayOAuthProvider(ctx.db, config, resolver);
  const issuer = issuerUrl(config);

  // RFC 9728 protected resource metadata. Served at the path-inserted URL for
  // /mcp and at the root form for clients that probe it.
  const prm = (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      resource: resourceUrl(config),
      authorization_servers: [issuer],
      scopes_supported: [...ALL_PERMISSIONS],
      bearer_methods_supported: ['header'],
      resource_name: 'Multi-Account MCP',
    });
  };
  r.get('/.well-known/oauth-protected-resource/mcp', prm);
  r.get('/.well-known/oauth-protected-resource', prm);

  // RFC 8414 authorization server metadata. Deliberately no
  // registration_endpoint: clients are the CIMD allowlist, nothing else.
  r.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...ALL_PERMISSIONS],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  });

  r.use('/oauth/token', tokenHandler({ provider }));
  r.use('/oauth/revoke', revocationHandler({ provider }));
  return r;
}

// ---- Browser surface: authorization + consent (session, CSRF) ----

function errorRedirect(redirectUri: string, issuer: string, error: string, description: string, state?: string): string {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state !== undefined) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuer);
  return url.href;
}

function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? [v] : [];
}

const AUTHORIZE_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
] as const;

export function oauthAuthorizeRoutes(ctx: AppContext, resolver: ClientResolver): Router {
  const r = Router();
  const { db, config } = ctx;
  const issuer = issuerUrl(config);
  const limiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 60 }); // per IP
  // Consent decisions already answered (single process, in memory).
  // Checked and recorded synchronously, so concurrent double-submits of the
  // same request cannot both create grants.
  const answered = new Map<string, number>();
  setInterval(() => {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [id, at] of answered) if (at < cutoff) answered.delete(id);
  }, PENDING_TTL_MS).unref();

  function badRequest(res: Response, message: string) {
    res.status(400).render('error.njk', { title: 'Can’t connect this app', message });
  }

  function renderConsent(
    res: Response,
    pending: PendingAuthorization,
    opts: { status?: number; error?: string | null; selected?: { permissions: string[]; accounts: number[]; name: string; expires: string } },
  ) {
    const redirectOrigin = new URL(pending.redirectUri).origin;
    // The approve/deny POST answers with a 302 to the client's redirect URI;
    // browsers apply form-action to that redirect target, so allow exactly it.
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'`,
    );
    res.setHeader('Cache-Control', 'no-store');
    const accounts = activeConnections(db).map((c) => {
      let email = '';
      try {
        email = connectionEmail(config.encryptionKey, c);
      } catch {
        email = '';
      }
      return { id: c.id, alias: c.alias, provider: c.provider, email, services: JSON.parse(c.services) as string[] };
    });
    const selected = opts.selected ?? {
      permissions: OAUTH_DEFAULT_PERMISSIONS.filter((p) => pending.grantable.includes(p)),
      accounts: [],
      name: pending.clientName,
      expires: '90',
    };
    res.status(opts.status ?? 200).render('oauth_consent.njk', {
      title: `Allow ${pending.clientName}?`,
      pending,
      redirectHost: new URL(pending.redirectUri).host,
      permissions: pending.grantable.map((p) => ({ id: p, label: PERMISSION_LABELS[p] })),
      accounts,
      otherGrants: activeGrantsForClient(db, pending.clientId),
      selected,
      expiryChoices: EXPIRY_CHOICES,
      error: opts.error ?? null,
    });
  }

  r.get('/oauth/authorize', async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      if (!limiter.consume(`authorize:${req.ip}`)) {
        return res.status(429).render('error.njk', { title: 'Too many requests', message: 'Try again later.' });
      }
      const q = req.query as Record<string, unknown>;
      const one = (k: string) => (typeof q[k] === 'string' ? (q[k] as string) : undefined);

      // Phase 1 — until client_id and redirect_uri are proven, never redirect.
      const clientId = one('client_id');
      const redirectUri = one('redirect_uri');
      if (!clientId || !redirectUri) return badRequest(res, 'The request is missing its client or redirect address.');
      const client = await resolver.resolve(clientId);
      if (!client) return badRequest(res, 'This application is not allowed to connect to this server.');
      if (!client.redirect_uris.includes(redirectUri)) {
        return badRequest(res, 'The redirect address is not registered for this application.');
      }

      // Phase 2 — errors go back to the (now trusted) redirect URI with iss.
      const state = one('state');
      const fail = (error: string, description: string) =>
        res.redirect(errorRedirect(redirectUri, issuer, error, description, state));
      if (AUTHORIZE_PARAMS.some((k) => Array.isArray(q[k]) || (q[k] !== undefined && typeof q[k] !== 'string'))) {
        return fail('invalid_request', 'Parameters must not be repeated');
      }
      if (one('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported');
      const codeChallenge = one('code_challenge');
      if (one('code_challenge_method') !== 'S256' || !codeChallenge || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
        return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
      }
      const resource = one('resource');
      if (resource !== undefined && !isAcceptedResource(config, resource)) {
        return fail('invalid_target', 'Unknown resource');
      }
      const requested = parseScope(one('scope'));
      if (requested === null) return fail('invalid_scope', 'Unknown scope requested');
      const grantable: Permission[] = requested.length ? requested : [...ALL_PERMISSIONS];

      // Owner authentication: the existing password + TOTP login, and a
      // recent one (same bar as creating a bearer-token connection).
      if (!req.session.userId) {
        req.session.returnTo = { url: req.originalUrl, at: Date.now() };
        return res.redirect('/login');
      }
      if (Date.now() - (req.session.lastAuthAt ?? 0) > RECENT_AUTH_WINDOW_MS) {
        return res.redirect(`/reauth?next=${encodeURIComponent(req.originalUrl)}`);
      }

      const pending: PendingAuthorization = {
        id: crypto.randomBytes(16).toString('base64url'),
        clientId,
        clientName: client.client_name ?? clientId,
        redirectUri,
        codeChallenge,
        state,
        grantable,
        authorizeUrl: req.originalUrl,
        createdAt: Date.now(),
      };
      req.session.oauthPending = pending;
      renderConsent(res, pending, {});
    } catch (err) {
      next(err);
    }
  });

  r.post('/oauth/authorize/decision', requireAuth, async (req, res, next) => {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const body = req.body as Record<string, unknown>;
      const pending = req.session.oauthPending;
      if (
        !pending ||
        body.request_id !== pending.id ||
        answered.has(pending.id) ||
        Date.now() - pending.createdAt > PENDING_TTL_MS
      ) {
        delete req.session.oauthPending;
        return badRequest(res, 'This authorization request has expired or was already answered. Start the connection again from the app.');
      }
      if (Date.now() - (req.session.lastAuthAt ?? 0) > RECENT_AUTH_WINDOW_MS) {
        delete req.session.oauthPending;
        return res.redirect(`/reauth?next=${encodeURIComponent(pending.authorizeUrl)}`);
      }
      // Single use: the request is consumed by this decision.
      answered.set(pending.id, Date.now());
      delete req.session.oauthPending;
      const userId = req.session.userId!;

      if (body.decision === 'deny') {
        recordSecurityEvent(db, 'oauth_grant_denied', req, userId);
        return res.redirect(errorRedirect(pending.redirectUri, issuer, 'access_denied', 'The owner denied the request', pending.state));
      }
      if (body.decision !== 'approve') return badRequest(res, 'Unknown decision.');

      // The client must still be allowlisted with this exact redirect URI.
      const client = await resolver.resolve(pending.clientId);
      if (!client || !client.redirect_uris.includes(pending.redirectUri)) {
        return badRequest(res, 'This application is no longer allowed to connect to this server.');
      }

      const submittedPerms = asArray(body.permissions);
      const submittedAccounts = asArray(body.accounts);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const expires = typeof body.expires === 'string' ? body.expires : '';
      const selected = {
        permissions: submittedPerms,
        accounts: submittedAccounts.map(Number).filter(Number.isInteger),
        name,
        expires,
      };
      const retry = (error: string) => {
        answered.delete(pending.id);
        req.session.oauthPending = pending;
        renderConsent(res, pending, { status: 400, error, selected });
      };

      const permissions = submittedPerms.filter(isPermission);
      if (permissions.length !== submittedPerms.length || !permissions.every((p) => pending.grantable.includes(p))) {
        return retry('A selected permission was not requested by this app.');
      }
      if (permissions.length === 0) return retry('Select at least one permission.');
      const activeIds = new Set(activeConnections(db).map((c) => c.id));
      const accountIds = [...new Set(selected.accounts)];
      if (accountIds.length !== submittedAccounts.length || !accountIds.every((id) => activeIds.has(id))) {
        return retry('A selected account is not available.');
      }
      if (accountIds.length === 0) return retry('Select the accounts this app may use.');
      if (!name || name.length > 80) return retry('Give this grant a name (up to 80 characters).');
      if (!(EXPIRY_CHOICES as readonly string[]).includes(expires)) return retry('Choose when this grant expires.');
      const expiresAt = new Date(Date.now() + Number(expires) * 24 * 60 * 60 * 1000);

      if (body.revoke_others === '1') {
        for (const g of activeGrantsForClient(db, pending.clientId)) {
          revokeMcpClient(db, g.id);
          recordSecurityEvent(db, 'mcp_client_revoked', req, userId, { client_id: g.id });
        }
      }
      const grant = createGrant(db, {
        name,
        oauthClientId: pending.clientId,
        permissions,
        allowedConnectionIds: accountIds,
        expiresAt,
      });
      const code = issueCode(db, {
        grantId: grant.id,
        oauthClientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.codeChallenge,
        scope: permissions,
        resource: resourceUrl(config),
      });
      recordSecurityEvent(db, 'oauth_grant_approved', req, userId, {
        client_id: grant.id,
        accounts: accountIds.length,
        permissions: permissions.length,
      });

      const url = new URL(pending.redirectUri);
      url.searchParams.set('code', code);
      if (pending.state !== undefined) url.searchParams.set('state', pending.state);
      url.searchParams.set('iss', issuer);
      res.redirect(url.href);
    } catch (err) {
      next(err);
    }
  });

  return r;
}

export function wwwAuthenticateHeader(ctx: AppContext, tokenPresented: boolean): string {
  const parts = [
    `resource_metadata="${protectedResourceMetadataUrl(ctx.config)}"`,
    `scope="${OAUTH_DEFAULT_PERMISSIONS.join(' ')}"`,
  ];
  if (tokenPresented) parts.push('error="invalid_token"', 'error_description="The access token is invalid or expired"');
  return `Bearer ${parts.join(', ')}`;
}
