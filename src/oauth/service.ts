import crypto from 'node:crypto';
import { and, eq, isNull, lt } from 'drizzle-orm';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Db } from '../db/index.js';
import { mcpClients, oauthCodes, oauthTokens } from '../db/schema.js';
import { hashSecret } from '../crypto/encryption.js';
import { isPermission, type Permission } from '../mcp/permissions.js';
import type { McpClient, McpClientRow } from '../mcp/clients.js';
import { recordSystemSecurityEvent } from '../security/events.js';

// OAuth grants, codes and tokens. A grant is an `mcp_clients` row with
// auth_type='oauth', so the existing permission checks, account allowlist,
// expiry, revocation, rate limit and activity log all apply unchanged. Every
// code and token is an opaque random value stored as a SHA-256 hash only.

export const CODE_TTL_MS = 60 * 1000;
export const ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000;
export const REFRESH_TOKEN_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ACCESS_PREFIX = 'mat_';
const REFRESH_PREFIX = 'mrt_';

function randomToken(prefix: string): string {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

export function parseScope(scope: string | undefined): Permission[] | null {
  if (scope === undefined) return [];
  const parts = scope.split(' ').filter(Boolean);
  if (!parts.every(isPermission)) return null;
  return [...new Set(parts)] as Permission[];
}

const joinScope = (perms: readonly string[]) => perms.join(' ');
const splitScope = (scope: string) => scope.split(' ').filter(Boolean);

function grantIsActive(row: McpClientRow | undefined, now = Date.now()): row is McpClientRow {
  return Boolean(
    row && row.authType === 'oauth' && !row.revokedAt && !(row.expiresAt && row.expiresAt.getTime() <= now),
  );
}

function getGrant(db: Db, id: number): McpClientRow | undefined {
  return db.select().from(mcpClients).where(eq(mcpClients.id, id)).get();
}

function grantPermissions(row: McpClientRow): Permission[] {
  return (JSON.parse(row.permissions) as string[]).filter(isPermission);
}

// ---- grants ----

export function createGrant(
  db: Db,
  input: {
    name: string;
    oauthClientId: string;
    permissions: Permission[];
    allowedConnectionIds: number[];
    expiresAt: Date | null;
  },
): McpClientRow {
  // An OAuth grant always names its accounts: never null ("all"), never empty.
  if (input.allowedConnectionIds.length === 0) throw new Error('OAuth grant requires an explicit account allowlist');
  if (input.permissions.length === 0) throw new Error('OAuth grant requires at least one permission');
  return db
    .insert(mcpClients)
    .values({
      name: input.name,
      // Unusable placeholder: oauth rows never authenticate by token_hash.
      tokenHash: hashSecret(`oauth-grant-${crypto.randomBytes(32).toString('base64url')}`),
      authType: 'oauth',
      oauthClientId: input.oauthClientId,
      permissions: JSON.stringify(input.permissions),
      allowedConnectionIds: JSON.stringify(input.allowedConnectionIds),
      createdAt: new Date(),
      expiresAt: input.expiresAt,
    })
    .returning()
    .get();
}

export function activeGrantsForClient(db: Db, oauthClientId: string): McpClientRow[] {
  return db
    .select()
    .from(mcpClients)
    .where(and(eq(mcpClients.authType, 'oauth'), eq(mcpClients.oauthClientId, oauthClientId), isNull(mcpClients.revokedAt)))
    .all()
    .filter((r) => grantIsActive(r));
}

// ---- authorization codes ----

export function issueCode(
  db: Db,
  input: {
    grantId: number;
    oauthClientId: string;
    redirectUri: string;
    codeChallenge: string;
    scope: Permission[];
    resource: string;
  },
): string {
  const code = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  db.insert(oauthCodes)
    .values({
      codeHash: hashSecret(code),
      mcpClientId: input.grantId,
      oauthClientId: input.oauthClientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scope: joinScope(input.scope),
      resource: input.resource,
      familyId: crypto.randomUUID(),
      expiresAt: new Date(now + CODE_TTL_MS),
      createdAt: new Date(now),
    })
    .run();
  return code;
}

function findCode(db: Db, code: string) {
  return db.select().from(oauthCodes).where(eq(oauthCodes.codeHash, hashSecret(code))).get();
}

// PKCE challenge lookup for the SDK token handler (runs before exchange).
export function challengeForCode(db: Db, oauthClientId: string, code: string): string {
  const row = findCode(db, code);
  if (!row || row.oauthClientId !== oauthClientId) throw new InvalidGrantError('Invalid authorization code');
  return row.codeChallenge;
}

function revokeFamily(db: Db, familyId: string): void {
  db.update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthTokens.familyId, familyId), isNull(oauthTokens.revokedAt)))
    .run();
}

function issueTokenPair(
  db: Db,
  grant: McpClientRow,
  input: { oauthClientId: string; familyId: string; scope: Permission[]; resource: string },
): OAuthTokens {
  const now = Date.now();
  const cap = grant.expiresAt ? grant.expiresAt.getTime() : Infinity;
  const accessExpires = Math.min(now + ACCESS_TOKEN_TTL_MS, cap);
  const refreshExpires = Math.min(now + REFRESH_TOKEN_IDLE_TTL_MS, cap);
  const access = randomToken(ACCESS_PREFIX);
  const refresh = randomToken(REFRESH_PREFIX);
  const base = {
    mcpClientId: grant.id,
    oauthClientId: input.oauthClientId,
    familyId: input.familyId,
    scope: joinScope(input.scope),
    resource: input.resource,
    createdAt: new Date(now),
  };
  db.insert(oauthTokens)
    .values([
      { ...base, tokenHash: hashSecret(access), type: 'access', expiresAt: new Date(accessExpires) },
      { ...base, tokenHash: hashSecret(refresh), type: 'refresh', expiresAt: new Date(refreshExpires) },
    ])
    .run();
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: Math.max(0, Math.floor((accessExpires - now) / 1000)),
    refresh_token: refresh,
    scope: joinScope(input.scope),
  };
}

export function exchangeCode(
  db: Db,
  input: {
    oauthClientId: string;
    code: string;
    redirectUri: string | undefined;
    resource: string | undefined; // already validated & canonicalized, or undefined
  },
): OAuthTokens {
  const row = findCode(db, input.code);
  if (!row || row.oauthClientId !== input.oauthClientId) throw new InvalidGrantError('Invalid authorization code');

  // Single use, enforced atomically. A second redemption means the code
  // leaked: revoke everything the first redemption produced (RFC 6749 §4.1.2).
  const claimed = db
    .update(oauthCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(oauthCodes.id, row.id), isNull(oauthCodes.usedAt)))
    .run();
  if (claimed.changes === 0) {
    revokeFamily(db, row.familyId);
    recordSystemSecurityEvent(db, 'oauth_code_replayed', { client_id: row.mcpClientId });
    throw new InvalidGrantError('Authorization code already used');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw new InvalidGrantError('Authorization code expired');
  // redirect_uri was part of the authorization request, so it is required
  // here and must match exactly (RFC 6749 §4.1.3).
  if (input.redirectUri !== row.redirectUri) throw new InvalidGrantError('redirect_uri does not match');
  if (input.resource !== undefined && input.resource !== row.resource) {
    throw new InvalidTargetError('resource does not match the authorization request');
  }
  const grant = getGrant(db, row.mcpClientId);
  if (!grantIsActive(grant)) throw new InvalidGrantError('Grant is no longer active');

  return issueTokenPair(db, grant, {
    oauthClientId: row.oauthClientId,
    familyId: row.familyId,
    scope: splitScope(row.scope).filter(isPermission),
    resource: row.resource,
  });
}

export function exchangeRefreshToken(
  db: Db,
  input: {
    oauthClientId: string;
    refreshToken: string;
    scopes: string[] | undefined;
    resource: string | undefined; // validated & canonicalized, or undefined
  },
): OAuthTokens {
  const row = db
    .select()
    .from(oauthTokens)
    .where(and(eq(oauthTokens.tokenHash, hashSecret(input.refreshToken)), eq(oauthTokens.type, 'refresh')))
    .get();
  if (!row || row.oauthClientId !== input.oauthClientId) throw new InvalidGrantError('Invalid refresh token');
  if (row.revokedAt) throw new InvalidGrantError('Refresh token revoked');

  // Rotation with reuse detection: a refresh token works exactly once.
  const claimed = db
    .update(oauthTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(oauthTokens.id, row.id), isNull(oauthTokens.usedAt), isNull(oauthTokens.revokedAt)))
    .run();
  if (claimed.changes === 0) {
    revokeFamily(db, row.familyId);
    recordSystemSecurityEvent(db, 'oauth_refresh_replayed', { client_id: row.mcpClientId });
    throw new InvalidGrantError('Refresh token already used');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw new InvalidGrantError('Refresh token expired');
  if (input.resource !== undefined && input.resource !== row.resource) {
    throw new InvalidTargetError('resource does not match the grant');
  }
  const grant = getGrant(db, row.mcpClientId);
  if (!grantIsActive(grant)) {
    revokeFamily(db, row.familyId);
    throw new InvalidGrantError('Grant is no longer active');
  }

  // The rotated-away access tokens of this family stop working now.
  db.update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthTokens.familyId, row.familyId), eq(oauthTokens.type, 'access'), isNull(oauthTokens.revokedAt)))
    .run();

  // The grant row is the owner's current authorization: owner edits to it
  // (via the MCP Connections page, recent re-auth required) take effect on
  // the next refresh. A narrower scope may be requested; never a wider one.
  const current = grantPermissions(grant);
  let scope: Permission[] = current;
  if (input.scopes && input.scopes.length) {
    if (!input.scopes.every((s) => (current as string[]).includes(s))) {
      throw new InvalidScopeError('Requested scope exceeds the grant');
    }
    scope = input.scopes as Permission[];
  }
  return issueTokenPair(db, grant, {
    oauthClientId: row.oauthClientId,
    familyId: row.familyId,
    scope,
    resource: row.resource,
  });
}

// RFC 7009. Revoking a refresh token also revokes the access tokens of its
// family. Unknown/foreign tokens are silently ignored per the RFC.
export function revokeToken(db: Db, oauthClientId: string, token: string): void {
  const row = db.select().from(oauthTokens).where(eq(oauthTokens.tokenHash, hashSecret(token))).get();
  if (!row || row.oauthClientId !== oauthClientId) return;
  if (row.type === 'refresh') revokeFamily(db, row.familyId);
  else db.update(oauthTokens).set({ revokedAt: new Date() }).where(eq(oauthTokens.id, row.id)).run();
  recordSystemSecurityEvent(db, 'oauth_token_revoked', { client_id: row.mcpClientId, type: row.type });
}

// ---- resource-server side: /mcp ----

export function isOAuthAccessToken(bearer: string): boolean {
  return bearer.startsWith(ACCESS_PREFIX);
}

// Resolves an access token to the grant's principal, or null. Checks the
// token (exists, access type, unexpired, unrevoked, audience) AND the grant
// (still oauth, unrevoked, unexpired) on every request. Effective
// permissions = grant permissions ∩ token scope; accounts = the grant's
// explicit allowlist (fail closed to none if it is somehow missing).
export function authenticateAccessToken(db: Db, bearer: string, expectedResource: string): McpClient | null {
  if (!isOAuthAccessToken(bearer)) return null;
  const tok = db
    .select()
    .from(oauthTokens)
    .where(and(eq(oauthTokens.tokenHash, hashSecret(bearer)), eq(oauthTokens.type, 'access')))
    .get();
  const now = Date.now();
  if (!tok || tok.revokedAt || tok.expiresAt.getTime() <= now) return null;
  if (tok.resource !== expectedResource) return null;
  const grant = getGrant(db, tok.mcpClientId);
  if (!grantIsActive(grant, now)) return null;

  const scope = new Set(splitScope(tok.scope));
  const allowed = grant.allowedConnectionIds ? (JSON.parse(grant.allowedConnectionIds) as number[]) : [];
  db.update(mcpClients).set({ lastUsedAt: new Date() }).where(eq(mcpClients.id, grant.id)).run();
  return {
    id: grant.id,
    name: grant.name,
    authType: 'oauth',
    permissions: grantPermissions(grant).filter((p) => scope.has(p)),
    allowedConnectionIds: allowed,
  };
}

// Housekeeping: drop long-expired codes/tokens (used refresh tokens are kept
// until they expire so replays are still detected).
export function purgeExpiredOAuth(db: Db): void {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  db.delete(oauthCodes).where(lt(oauthCodes.expiresAt, cutoff)).run();
  db.delete(oauthTokens).where(lt(oauthTokens.expiresAt, cutoff)).run();
}
