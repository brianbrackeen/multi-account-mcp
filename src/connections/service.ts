import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { connections } from '../db/schema.js';
import { decrypt, encrypt } from '../crypto/encryption.js';
import { GOOGLE_MAIL_SCOPES } from '../providers/google/oauth.js';
import { MICROSOFT_MAIL_SCOPES } from '../providers/microsoft/oauth.js';
import type { ConnectionRow } from '../providers/tokens.js';

export type { ConnectionRow };

export const MAIL_CAPABILITIES = ['read', 'draft', 'modify', 'send'] as const;
export type MailCapability = (typeof MAIL_CAPABILITIES)[number];

// Derive which mail capabilities the granted scopes actually cover, so the UI
// and MCP layer never claim more than the provider authorized.
export function mailCapabilitiesFromScopes(provider: string, grantedScopes: string): MailCapability[] {
  const table = provider === 'google' ? GOOGLE_MAIL_SCOPES : MICROSOFT_MAIL_SCOPES;
  const granted = new Set(grantedScopes.split(/\s+/).filter(Boolean));
  const caps = MAIL_CAPABILITIES.filter((cap) => (table[cap] ?? []).every((s) => granted.has(s)));
  // gmail.modify implies read access even if readonly wasn't kept.
  if (provider === 'google' && granted.has('https://www.googleapis.com/auth/gmail.modify') && !caps.includes('read')) {
    caps.unshift('read');
  }
  return caps;
}

export function servicesFromScopes(grantedScopes: string): string[] {
  const services = new Set<string>();
  const s = grantedScopes;
  if (/gmail|Mail\.Read|Mail\.ReadWrite|Mail\.Send/.test(s)) services.add('mail');
  if (/calendar|Calendars\./i.test(s)) services.add('calendar');
  if (/\/drive|Files\./.test(s)) services.add('drive');
  return [...services];
}

function defaultAlias(db: Db, email: string): string {
  const base = (email.split('@')[0] ?? 'account')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'account';
  let alias = base;
  let n = 2;
  while (db.select().from(connections).where(eq(connections.alias, alias)).get()) {
    alias = `${base}-${n++}`;
  }
  return alias;
}

export interface UpsertResult {
  connection: ConnectionRow;
  isNew: boolean;
}

export function upsertConnection(
  db: Db,
  key: Buffer,
  input: {
    provider: 'google' | 'microsoft';
    providerAccountId: string;
    email: string;
    accessToken: string;
    refreshToken: string | null;
    expiresIn: number;
    grantedScopes: string;
  },
): UpsertResult {
  const now = new Date();
  const existing = db
    .select()
    .from(connections)
    .where(eq(connections.providerAccountId, input.providerAccountId))
    .all()
    .find((c) => c.provider === input.provider);

  const tokenFields = {
    emailEnc: encrypt(input.email, key),
    accessTokenEnc: encrypt(input.accessToken, key),
    ...(input.refreshToken ? { refreshTokenEnc: encrypt(input.refreshToken, key) } : {}),
    tokenExpiresAt: new Date(Date.now() + input.expiresIn * 1000),
    grantedScopes: input.grantedScopes,
    services: JSON.stringify(servicesFromScopes(input.grantedScopes)),
    mailCapabilities: JSON.stringify(mailCapabilitiesFromScopes(input.provider, input.grantedScopes)),
    status: 'connected',
    lastSuccessAt: now,
    updatedAt: now,
    revokedAt: null,
  };

  if (existing) {
    db.update(connections).set(tokenFields).where(eq(connections.id, existing.id)).run();
    return { connection: db.select().from(connections).where(eq(connections.id, existing.id)).get()!, isNew: false };
  }

  const inserted = db
    .insert(connections)
    .values({
      uuid: crypto.randomUUID(),
      provider: input.provider,
      providerAccountId: input.providerAccountId,
      alias: defaultAlias(db, input.email),
      createdAt: now,
      ...tokenFields,
    })
    .returning()
    .get();
  return { connection: inserted, isNew: true };
}

export function listConnections(db: Db): ConnectionRow[] {
  return db.select().from(connections).orderBy(connections.alias).all();
}

export function activeConnections(db: Db): ConnectionRow[] {
  return listConnections(db).filter((c) => c.status !== 'disconnected');
}

export function getConnection(db: Db, id: number): ConnectionRow | undefined {
  return db.select().from(connections).where(eq(connections.id, id)).get();
}

export function getConnectionByAlias(db: Db, alias: string): ConnectionRow | undefined {
  return db.select().from(connections).where(eq(connections.alias, alias)).get();
}

export function connectionEmail(key: Buffer, conn: ConnectionRow): string {
  return decrypt(conn.emailEnc, key);
}

export function renameAlias(db: Db, id: number, alias: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(alias)) {
    return 'Alias must be 1–32 characters: lowercase letters, numbers, dashes.';
  }
  const clash = db.select().from(connections).where(eq(connections.alias, alias)).get();
  if (clash && clash.id !== id) return 'That alias is already in use.';
  db.update(connections).set({ alias, updatedAt: new Date() }).where(eq(connections.id, id)).run();
  return null;
}

// Wipe tokens locally regardless of provider-side revocation result.
export function disconnectLocally(db: Db, key: Buffer, id: number): void {
  const now = new Date();
  db.update(connections)
    .set({
      accessTokenEnc: encrypt('', key),
      refreshTokenEnc: null,
      tokenExpiresAt: null,
      status: 'disconnected',
      revokedAt: now,
      updatedAt: now,
    })
    .where(eq(connections.id, id))
    .run();
}
