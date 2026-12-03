import { Router } from 'express';
import type { AppContext } from '../../app.js';
import { requireAuth } from '../../auth/middleware.js';
import { getOwner } from '../owner.js';
import { APP_VERSION } from '../../version.js';
import { activeConnections } from '../../connections/service.js';
import { listMcpClients } from '../../mcp/clients.js';
import { listActivity } from '../../activity/log.js';

export function dashboardRoutes(ctx: AppContext): Router {
  const r = Router();

  r.get('/', requireAuth, (req, res) => {
    const owner = getOwner(ctx.db);
    const accounts = activeConnections(ctx.db);
    const clients = listMcpClients(ctx.db).filter((c) => !c.revokedAt);
    res.render('dashboard.njk', {
      title: 'Dashboard',
      owner,
      version: APP_VERSION,
      accounts,
      connectionCount: accounts.length,
      mcpStatus: clients.length > 0 ? `Active (${clients.length} client${clients.length === 1 ? '' : 's'})` : 'No clients yet',
      recentActivity: listActivity(ctx.db, { limit: 10 }),
    });
  });

  return r;
}
