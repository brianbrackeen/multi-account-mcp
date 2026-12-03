import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import nunjucks from 'nunjucks';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { Db } from './db/index.js';
import { createSessionMiddleware } from './auth/sessions.js';
import { csrfProtection } from './auth/middleware.js';
import { setupRoutes } from './web/routes/setup.js';
import { authRoutes } from './web/routes/auth.js';
import { dashboardRoutes } from './web/routes/dashboard.js';
import { securityRoutes } from './web/routes/security.js';
import { healthRoutes } from './web/routes/health.js';
import { settingsRoutes } from './web/routes/settings.js';
import { accountsRoutes } from './web/routes/accounts.js';
import { clientsRoutes } from './web/routes/clients.js';
import { activityRoutes } from './web/routes/activity.js';
import { mcpRoutes } from './mcp/routes.js';
import { oauthApiRoutes, oauthAuthorizeRoutes } from './oauth/routes.js';
import { createClientResolver } from './oauth/client-metadata.js';
import { getSetupState } from './web/owner.js';
import type { FetchLike } from './providers/types.js';

export interface AppContext {
  config: Config;
  db: Db;
  log: Logger;
  fetchFn: FetchLike;
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Static assets are cached for an hour; this boot-time stamp busts the cache
// on every deploy (each deploy restarts the process).
const ASSET_VERSION = Date.now().toString(36);

export function createApp(ctx: AppContext): Express {
  const app = express();
  app.set('trust proxy', 'loopback'); // Caddy on the same host
  app.disable('x-powered-by');

  const views = path.join(ROOT, 'src/web/views');
  nunjucks.configure(views, { autoescape: true, express: app, noCache: ctx.config.NODE_ENV !== 'production' });
  app.set('view engine', 'njk');

  app.use('/static', express.static(path.join(ROOT, 'src/web/public'), { maxAge: '1h' }));

  const oauthClients = ctx.config.oauthEnabled
    ? createClientResolver({ allowedClientIds: ctx.config.oauthAllowedClientIds, fetchFn: ctx.fetchFn, log: ctx.log })
    : null;

  // Bearer-token API surface: mounted before sessions/CSRF (no cookies) and
  // before the setup redirect (it answers 401, never 302).
  app.use(mcpRoutes(ctx));
  // OAuth metadata/token/revocation are cookie-less JSON APIs too.
  if (oauthClients) app.use(oauthApiRoutes(ctx, oauthClients));

  app.use(express.urlencoded({ extended: false, limit: '64kb' }));
  app.use(createSessionMiddleware(ctx.db, ctx.config.SESSION_SECRET, ctx.config.NODE_ENV === 'production'));
  app.use(csrfProtection);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader(
      'Content-Security-Policy',
      // form-action must include the OAuth authorize origins: browsers
      // (Chrome) enforce it against the redirect TARGET of a form
      // submission, and the connect buttons POST here then 302 to the
      // provider's consent page.
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; form-action 'self' https://accounts.google.com https://login.microsoftonline.com; frame-ancestors 'none'",
    );
    res.locals.authenticated = Boolean(req.session.userId);
    res.locals.assetVersion = ASSET_VERSION;
    res.locals.currentPath = req.path;
    next();
  });

  // Redirect everything to the setup wizard until an owner exists.
  app.use((req, res, next) => {
    const state = getSetupState(ctx.db);
    if (state !== 'complete' && !req.path.startsWith('/setup') && !req.path.startsWith('/static') && req.path !== '/health') {
      return res.redirect('/setup');
    }
    next();
  });

  app.use(healthRoutes(ctx));
  if (oauthClients) app.use(oauthAuthorizeRoutes(ctx, oauthClients));
  app.use(setupRoutes(ctx));
  app.use(authRoutes(ctx));
  app.use(dashboardRoutes(ctx));
  app.use(securityRoutes(ctx));
  app.use(settingsRoutes(ctx));
  app.use(accountsRoutes(ctx));
  app.use(clientsRoutes(ctx));
  app.use(activityRoutes(ctx));

  app.use((req, res) => {
    res.status(404).render('error.njk', { title: 'Not found', message: 'Page not found.' });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    ctx.log.error({ err: { message: err.message, stack: err.stack }, path: req.path }, 'unhandled error');
    res.status(500).render('error.njk', { title: 'Error', message: 'Something went wrong.' });
  });

  return app;
}
