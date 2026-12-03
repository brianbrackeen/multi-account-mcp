import { Router } from 'express';
import { sql } from 'drizzle-orm';
import type { AppContext } from '../../app.js';
import { APP_VERSION } from '../../version.js';

// Simple health endpoint. No environment details exposed.
export function healthRoutes(ctx: AppContext): Router {
  const r = Router();

  r.get('/health', (req, res) => {
    let dbOk = false;
    try {
      ctx.db.get(sql`select 1`);
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const ok = dbOk;
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded', db: dbOk, version: APP_VERSION });
  });

  return r;
}
