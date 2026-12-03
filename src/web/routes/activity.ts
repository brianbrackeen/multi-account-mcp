import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { requireAuth } from '../../auth/middleware.js';
import { listActivity } from '../../activity/log.js';
import { listMcpClients } from '../../mcp/clients.js';
import { activeConnections } from '../../connections/service.js';

export function activityRoutes(ctx: AppContext): Router {
  const r = Router();

  r.get('/activity', requireAuth, (req, res) => {
    const q = req.query as Record<string, string>;
    const entries = listActivity(ctx.db, {
      clientId: q.client ? Number(q.client) : undefined,
      accountAlias: q.account || undefined,
      action: q.action || undefined,
      status: q.status || undefined,
      limit: 200,
    });
    const clients = listMcpClients(ctx.db);
    const clientNames = new Map(clients.map((c) => [c.id, c.name]));
    res.render('activity.njk', {
      title: 'Activity',
      entries: entries.map((e) => ({ ...e, clientName: e.clientId ? (clientNames.get(e.clientId) ?? `#${e.clientId}`) : '—' })),
      clients,
      accounts: activeConnections(ctx.db),
      filters: { client: q.client ?? '', account: q.account ?? '', action: q.action ?? '', status: q.status ?? '' },
    });
  });

  return r;
}
