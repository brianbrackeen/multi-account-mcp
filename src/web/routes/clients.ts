import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { requireAuth, requireRecentAuth } from '../../auth/middleware.js';
import { createMcpClient, getMcpClient, listMcpClients, revokeMcpClient, updateMcpClient } from '../../mcp/clients.js';
import { ALL_PERMISSIONS, PERMISSION_LABELS, isPermission, type Permission } from '../../mcp/permissions.js';
import { activeConnections } from '../../connections/service.js';
import { recordSecurityEvent } from '../../security/events.js';

declare module 'express-session' {
  interface SessionData {
    // One-time display of a freshly created MCP token.
    pendingMcpToken?: { token: string; clientId: number; name: string };
  }
}

export function clientsRoutes(ctx: AppContext): Router {
  const r = Router();
  const { db, config } = ctx;

  r.get('/clients', requireAuth, (req, res) => {
    const rows = listMcpClients(db).map((c) => ({
      ...c,
      permissions: JSON.parse(c.permissions) as string[],
      allowed: c.allowedConnectionIds ? (JSON.parse(c.allowedConnectionIds) as number[]) : null,
    }));
    const accounts = activeConnections(db);
    res.render('clients.njk', {
      title: 'MCP Connections',
      clients: rows,
      accounts,
      permissions: ALL_PERMISSIONS,
      permissionLabels: PERMISSION_LABELS,
      mcpUrl: `${config.APP_URL}/mcp`,
      notice: (req.query.notice as string) ?? null,
      error: (req.query.error as string) ?? null,
    });
  });

  interface ParsedClientForm {
    name: string;
    permissions: Permission[];
    allowedConnectionIds: number[] | null;
  }

  // OAuth grants must always name their accounts (no null-means-all).
  function parseClientForm(body: Record<string, string | string[]>, oauthGrant = false): ParsedClientForm | string {
    const name = String(body.name ?? '').trim();
    if (!name || name.length > 80) return 'Give the connection a name (e.g. "Claude Code laptop").';
    const rawPerms = Array.isArray(body.permissions) ? body.permissions : body.permissions ? [body.permissions] : [];
    const permissions = rawPerms.filter((p): p is Permission => typeof p === 'string' && isPermission(p));
    if (permissions.length === 0) return 'Select at least one permission.';
    const rawAccounts = Array.isArray(body.accounts) ? body.accounts : body.accounts ? [body.accounts] : [];
    if (oauthGrant && body.account_scope !== 'selected') return 'OAuth grants must list their accounts explicitly.';
    if (oauthGrant) {
      const active = new Set(activeConnections(db).map((c) => c.id));
      if (!rawAccounts.every((a) => active.has(Number(a)))) return 'A selected account is not available.';
    }
    const allowedConnectionIds =
      body.account_scope === 'selected' ? rawAccounts.map((a) => Number(a)).filter((n) => Number.isInteger(n)) : null;
    if (allowedConnectionIds !== null && allowedConnectionIds.length === 0) {
      return 'Select at least one account, or allow all accounts.';
    }
    return { name, permissions, allowedConnectionIds };
  }

  r.post('/clients', requireAuth, requireRecentAuth, (req, res) => {
    const body = req.body as Record<string, string | string[]>;
    const parsed = parseClientForm(body);
    if (typeof parsed === 'string') return res.redirect('/clients?error=' + encodeURIComponent(parsed));
    const expiresDays = Number(body.expires_days ?? 0);
    const expiresAt = expiresDays > 0 ? new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000) : null;

    const { client, token } = createMcpClient(db, { ...parsed, expiresAt });
    recordSecurityEvent(db, 'mcp_client_created', req, req.session.userId, { client_id: client.id });
    req.session.pendingMcpToken = { token, clientId: client.id, name: parsed.name };
    res.redirect('/clients/token');
  });

  r.get('/clients/:id/edit', requireAuth, (req, res) => {
    const client = getMcpClient(db, Number(req.params.id));
    if (!client || client.revokedAt) return res.redirect('/clients');
    res.render('client_edit.njk', {
      title: 'Edit connection',
      client: {
        ...client,
        permissions: JSON.parse(client.permissions) as string[],
        allowed: client.allowedConnectionIds ? (JSON.parse(client.allowedConnectionIds) as number[]) : null,
      },
      accounts: activeConnections(db),
      permissions: ALL_PERMISSIONS,
      permissionLabels: PERMISSION_LABELS,
      error: (req.query.error as string) ?? null,
    });
  });

  r.post('/clients/:id/edit', requireAuth, requireRecentAuth, (req, res) => {
    const client = getMcpClient(db, Number(req.params.id));
    if (!client || client.revokedAt) return res.redirect('/clients');
    const body = req.body as Record<string, string | string[]>;
    const parsed = parseClientForm(body, client.authType === 'oauth');
    if (typeof parsed === 'string') {
      return res.redirect(`/clients/${client.id}/edit?error=` + encodeURIComponent(parsed));
    }
    const expiryMode = String(body.expiry_mode ?? 'keep');
    const expiresDays = Number(body.expires_days ?? 0);
    const expiresAt =
      expiryMode === 'never'
        ? null
        : expiryMode === 'days' && expiresDays > 0
          ? new Date(Date.now() + expiresDays * 24 * 60 * 60 * 1000)
          : client.expiresAt;

    updateMcpClient(db, client.id, { ...parsed, expiresAt });
    recordSecurityEvent(db, 'mcp_client_updated', req, req.session.userId, { client_id: client.id });
    res.redirect('/clients?notice=' + encodeURIComponent(`Updated "${parsed.name}".`));
  });

  // One-time token display with per-client setup instructions.
  r.get('/clients/token', requireAuth, (req, res) => {
    const pending = req.session.pendingMcpToken;
    if (!pending) return res.redirect('/clients');
    res.render('client_token.njk', {
      title: 'Connection created',
      name: pending.name,
      token: pending.token,
      mcpUrl: `${config.APP_URL}/mcp`,
    });
  });

  r.post('/clients/token/ack', requireAuth, (req, res) => {
    delete req.session.pendingMcpToken;
    res.redirect('/clients?notice=' + encodeURIComponent('Connection ready.'));
  });

  r.post('/clients/:id/revoke', requireAuth, requireRecentAuth, (req, res) => {
    const id = Number(req.params.id);
    revokeMcpClient(db, id);
    recordSecurityEvent(db, 'mcp_client_revoked', req, req.session.userId, { client_id: id });
    res.redirect('/clients?notice=' + encodeURIComponent('Connection revoked.'));
  });

  return r;
}
