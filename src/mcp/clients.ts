import crypto from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { mcpClients, oauthTokens } from '../db/schema.js';
import { hashSecret } from '../crypto/encryption.js';
import type { Permission } from './permissions.js';

export type McpClientRow = typeof mcpClients.$inferSelect;

export interface McpClient {
  id: number;
  name: string;
  // 'oauth' principals come from an OAuth grant (see oauth/store.ts).
  authType: 'bearer' | 'oauth';
  permissions: Permission[];
  // null = all connections allowed (the default)
  allowedConnectionIds: number[] | null;
}

export function createMcpClient(
  db: Db,
  input: {
    name: string;
    permissions: Permission[];
    allowedConnectionIds: number[] | null;
    expiresAt?: Date | null;
  },
): { client: McpClientRow; token: string } {
  // ≥256 bits of entropy, displayed once, stored hashed.
  const token = `mcp_${crypto.randomBytes(32).toString('base64url')}`;
  const client = db
    .insert(mcpClients)
    .values({
      name: input.name,
      tokenHash: hashSecret(token),
      permissions: JSON.stringify(input.permissions),
      allowedConnectionIds: input.allowedConnectionIds ? JSON.stringify(input.allowedConnectionIds) : null,
      createdAt: new Date(),
      expiresAt: input.expiresAt ?? null,
    })
    .returning()
    .get();
  return { client, token };
}

// Constant-shape lookup: hash the presented token and compare against stored
// hashes. The token itself is high-entropy so SHA-256 lookup is safe.
export function authenticateMcpToken(db: Db, bearer: string): McpClient | null {
  if (!bearer.startsWith('mcp_') || bearer.length < 20) return null;
  const hash = hashSecret(bearer);
  const row = db.select().from(mcpClients).where(eq(mcpClients.tokenHash, hash)).get();
  if (!row) return null;
  // OAuth grants never authenticate with a static bearer token.
  if (row.authType !== 'bearer') return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() < Date.now()) return null;
  db.update(mcpClients).set({ lastUsedAt: new Date() }).where(eq(mcpClients.id, row.id)).run();
  return toClient(row);
}

export function toClient(row: McpClientRow): McpClient {
  return {
    id: row.id,
    name: row.name,
    authType: row.authType === 'oauth' ? 'oauth' : 'bearer',
    permissions: JSON.parse(row.permissions) as Permission[],
    allowedConnectionIds: row.allowedConnectionIds ? (JSON.parse(row.allowedConnectionIds) as number[]) : null,
  };
}

export function listMcpClients(db: Db): McpClientRow[] {
  return db.select().from(mcpClients).orderBy(mcpClients.name).all();
}

export function getMcpClient(db: Db, id: number): McpClientRow | undefined {
  return db.select().from(mcpClients).where(eq(mcpClients.id, id)).get();
}

// Edits the client's label and authorization, keeping the token untouched.
export function updateMcpClient(
  db: Db,
  id: number,
  input: {
    name: string;
    permissions: Permission[];
    allowedConnectionIds: number[] | null;
    expiresAt: Date | null;
  },
): void {
  db.update(mcpClients)
    .set({
      name: input.name,
      permissions: JSON.stringify(input.permissions),
      allowedConnectionIds: input.allowedConnectionIds ? JSON.stringify(input.allowedConnectionIds) : null,
      expiresAt: input.expiresAt,
    })
    .where(eq(mcpClients.id, id))
    .run();
}

// Revoking an OAuth grant also revokes every access and refresh token it
// issued (token checks consult the grant row too; this keeps the rows honest).
export function revokeMcpClient(db: Db, id: number): void {
  const now = new Date();
  db.transaction((tx) => {
    tx.update(mcpClients).set({ revokedAt: now }).where(eq(mcpClients.id, id)).run();
    tx.update(oauthTokens)
      .set({ revokedAt: now })
      .where(and(eq(oauthTokens.mcpClientId, id), isNull(oauthTokens.revokedAt)))
      .run();
  });
}

export function clientHasPermission(client: McpClient, permission: Permission): boolean {
  return client.permissions.includes(permission);
}

export function clientMayUseConnection(client: McpClient, connectionId: number): boolean {
  return client.allowedConnectionIds === null || client.allowedConnectionIds.includes(connectionId);
}
