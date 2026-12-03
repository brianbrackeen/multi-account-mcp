import { eq } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { providerCredentials } from '../db/schema.js';
import { encrypt, decrypt } from '../crypto/encryption.js';

export interface OAuthAppCredentials {
  clientId: string;
  clientSecret: string;
  config: Record<string, string>;
}

export function saveProviderCredentials(
  db: Db,
  key: Buffer,
  provider: string,
  creds: { clientId: string; clientSecret: string; config?: Record<string, string> },
): void {
  db.insert(providerCredentials)
    .values({
      provider,
      clientIdEnc: encrypt(creds.clientId, key),
      clientSecretEnc: encrypt(creds.clientSecret, key),
      config: creds.config ? JSON.stringify(creds.config) : null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: providerCredentials.provider,
      set: {
        clientIdEnc: encrypt(creds.clientId, key),
        clientSecretEnc: encrypt(creds.clientSecret, key),
        config: creds.config ? JSON.stringify(creds.config) : null,
        updatedAt: new Date(),
      },
    })
    .run();
}

export function getProviderCredentials(db: Db, key: Buffer, provider: string): OAuthAppCredentials | null {
  const row = db.select().from(providerCredentials).where(eq(providerCredentials.provider, provider)).get();
  if (!row) return null;
  return {
    clientId: decrypt(row.clientIdEnc, key),
    clientSecret: decrypt(row.clientSecretEnc, key),
    config: row.config ? (JSON.parse(row.config) as Record<string, string>) : {},
  };
}

export function providerConfigured(db: Db, provider: string): boolean {
  return Boolean(db.select().from(providerCredentials).where(eq(providerCredentials.provider, provider)).get());
}
