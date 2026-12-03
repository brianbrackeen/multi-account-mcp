import { desc } from 'drizzle-orm';
import type { Request } from 'express';
import type { Db } from '../db/index.js';
import { securityEvents } from '../db/schema.js';

export type SecurityEventType =
  | 'setup_completed'
  | 'login_succeeded'
  | 'login_failed'
  | 'mfa_failed'
  | 'mfa_recovery_used'
  | 'recovery_codes_regenerated'
  | 'totp_reenrolled'
  | 'password_changed'
  | 'reauth_succeeded'
  | 'reauth_failed'
  | 'logout'
  | 'other_sessions_logged_out'
  | 'provider_credentials_updated'
  | 'account_connected'
  | 'account_reconnected'
  | 'account_disconnected'
  | 'mcp_client_created'
  | 'mcp_client_updated'
  | 'mcp_client_revoked'
  | 'oauth_grant_approved'
  | 'oauth_grant_denied'
  | 'oauth_code_replayed'
  | 'oauth_refresh_replayed'
  | 'oauth_token_revoked';

// `meta` must never contain secrets or content — identifiers and counts only.
export function recordSecurityEvent(
  db: Db,
  type: SecurityEventType,
  req: Request,
  userId?: number,
  meta?: Record<string, string | number>,
): void {
  db.insert(securityEvents)
    .values({
      type,
      userId: userId ?? null,
      ip: req.ip ?? null,
      userAgent: req.get('user-agent')?.slice(0, 255) ?? null,
      meta: meta ? JSON.stringify(meta) : null,
      createdAt: new Date(),
    })
    .run();
}

// For events raised outside a browser request (e.g. the OAuth token endpoint's
// replay detection), where there is no session user to attribute.
export function recordSystemSecurityEvent(
  db: Db,
  type: SecurityEventType,
  meta?: Record<string, string | number>,
  ip?: string,
): void {
  db.insert(securityEvents)
    .values({ type, userId: null, ip: ip ?? null, userAgent: null, meta: meta ? JSON.stringify(meta) : null, createdAt: new Date() })
    .run();
}

export function recentSecurityEvents(db: Db, limit = 50) {
  return db.select().from(securityEvents).orderBy(desc(securityEvents.createdAt)).limit(limit).all();
}
