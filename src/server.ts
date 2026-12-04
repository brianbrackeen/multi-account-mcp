import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { openDb } from './db/index.js';
import { createApp } from './app.js';
import { startActivityPurgeSchedule } from './activity/log.js';
import { purgeExpiredOAuth } from './oauth/service.js';

const config = loadConfig();
const log = createLogger(config.LOG_LEVEL);
const db = openDb(config.DATA_DIR);
const app = createApp({ config, db, log, fetchFn: fetch });
startActivityPurgeSchedule(db);
purgeExpiredOAuth(db);
setInterval(() => purgeExpiredOAuth(db), 60 * 60 * 1000).unref();

// Bind to localhost only: Caddy terminates TLS and proxies to us.
const server = app.listen(config.PORT, '127.0.0.1', () => {
  log.info({ port: config.PORT }, 'multi-account-mcp listening');
});

function shutdown(signal: string) {
  log.info({ signal }, 'shutting down');
  server.close(() => {
    // Checkpoint and close SQLite so no stale WAL file outlives the process.
    try {
      db.$client.close();
    } catch (err) {
      log.warn({ err }, 'closing database failed');
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
