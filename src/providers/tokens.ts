import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { connections } from '../db/schema.js';
import { decrypt, encrypt } from '../crypto/encryption.js';
import { getProviderCredentials } from './credentials.js';
import { refreshAccessToken as googleRefresh } from './google/oauth.js';
import { refreshAccessToken as microsoftRefresh } from './microsoft/oauth.js';
import { ProviderError, type FetchLike } from './types.js';

const EXPIRY_SLACK_MS = 60_000;

export type ConnectionRow = typeof connections.$inferSelect;

// Returns a currently valid access token for the connection, refreshing (and
// persisting) if it is expired or about to expire. Marks the connection
// needs_reconnect when the provider says the grant is gone.
export async function getValidAccessToken(
  db: Db,
  key: Buffer,
  fetchFn: FetchLike,
  conn: ConnectionRow,
): Promise<string> {
  if (conn.status === 'disconnected' || conn.revokedAt) {
    throw new ProviderError(`Account "${conn.alias}" is disconnected`, 'reconnect_required');
  }
  const expiresAt = conn.tokenExpiresAt?.getTime() ?? 0;
  if (expiresAt - EXPIRY_SLACK_MS > Date.now()) {
    return decrypt(conn.accessTokenEnc, key);
  }

  if (!conn.refreshTokenEnc) {
    markNeedsReconnect(db, conn.id);
    throw new ProviderError(`Account "${conn.alias}" has no refresh token; reconnect it`, 'reconnect_required');
  }
  const creds = getProviderCredentials(db, key, conn.provider);
  if (!creds) throw new ProviderError(`${conn.provider} OAuth app is not configured`, 'auth');

  try {
    const base = {
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      refreshToken: decrypt(conn.refreshTokenEnc, key),
    };
    const refreshed =
      conn.provider === 'google'
        ? await googleRefresh(fetchFn, base)
        : await microsoftRefresh(fetchFn, { ...base, tenant: creds.config.tenant ?? 'common' });
    db.update(connections)
      .set({
        accessTokenEnc: encrypt(refreshed.accessToken, key),
        // Some providers rotate refresh tokens on use — keep the newest.
        ...(refreshed.refreshToken ? { refreshTokenEnc: encrypt(refreshed.refreshToken, key) } : {}),
        tokenExpiresAt: new Date(Date.now() + refreshed.expiresIn * 1000),
        status: 'connected',
        updatedAt: new Date(),
      })
      .where(eq(connections.id, conn.id))
      .run();
    return refreshed.accessToken;
  } catch (err) {
    if (err instanceof ProviderError && err.category === 'reconnect_required') {
      markNeedsReconnect(db, conn.id);
    }
    throw err;
  }
}

export function markNeedsReconnect(db: Db, connectionId: number): void {
  db.update(connections)
    .set({ status: 'needs_reconnect', updatedAt: new Date() })
    .where(eq(connections.id, connectionId))
    .run();
}

export function markSuccess(db: Db, connectionId: number): void {
  db.update(connections)
    .set({ lastSuccessAt: new Date(), status: 'connected', updatedAt: new Date() })
    .where(eq(connections.id, connectionId))
    .run();
}
