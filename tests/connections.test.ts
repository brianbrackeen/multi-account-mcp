import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb } from '../src/db/index.js';
import {
  upsertConnection,
  mailCapabilitiesFromScopes,
  renameAlias,
  disconnectLocally,
  getConnection,
  connectionEmail,
} from '../src/connections/service.js';
import { getValidAccessToken } from '../src/providers/tokens.js';
import { saveProviderCredentials } from '../src/providers/credentials.js';
import { decrypt } from '../src/crypto/encryption.js';
import { ProviderError } from '../src/providers/types.js';

const key = crypto.randomBytes(32);

const GOOGLE_INPUT = {
  provider: 'google' as const,
  providerAccountId: 'sub-123',
  email: 'owner@example.com',
  accessToken: 'at-1',
  refreshToken: 'rt-1',
  expiresIn: 3600,
  grantedScopes: 'openid email https://www.googleapis.com/auth/gmail.readonly',
};

describe('mailCapabilitiesFromScopes', () => {
  it('derives the capability ladder from granted google scopes', () => {
    expect(mailCapabilitiesFromScopes('google', 'https://www.googleapis.com/auth/gmail.readonly')).toEqual(['read']);
    expect(
      mailCapabilitiesFromScopes(
        'google',
        'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.send',
      ),
    ).toEqual(['read', 'draft', 'send']);
    expect(mailCapabilitiesFromScopes('google', 'openid email')).toEqual([]);
  });

  it('derives microsoft capabilities', () => {
    expect(
      mailCapabilitiesFromScopes('microsoft', 'https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Mail.ReadWrite'),
    ).toEqual(['read', 'draft', 'modify']);
  });
});

describe('upsertConnection', () => {
  it('creates a new connection with encrypted fields and a derived alias', () => {
    const db = openTestDb();
    const { connection, isNew } = upsertConnection(db, key, GOOGLE_INPUT);
    expect(isNew).toBe(true);
    expect(connection.alias).toBe('owner');
    expect(connection.emailEnc).not.toContain('example.com');
    expect(connectionEmail(key, connection)).toBe('owner@example.com');
    expect(decrypt(connection.accessTokenEnc, key)).toBe('at-1');
    expect(JSON.parse(connection.mailCapabilities)).toEqual(['read']);
    expect(JSON.parse(connection.services)).toEqual(['mail']);
  });

  it('deduplicates aliases across accounts with the same local part', () => {
    const db = openTestDb();
    upsertConnection(db, key, GOOGLE_INPUT);
    const second = upsertConnection(db, key, { ...GOOGLE_INPUT, providerAccountId: 'sub-456', email: 'owner@other.com' });
    expect(second.connection.alias).toBe('owner-2');
  });

  it('reconnecting the same account updates tokens and keeps the alias', () => {
    const db = openTestDb();
    const first = upsertConnection(db, key, GOOGLE_INPUT);
    renameAlias(db, first.connection.id, 'personal');
    const again = upsertConnection(db, key, {
      ...GOOGLE_INPUT,
      accessToken: 'at-2',
      grantedScopes: GOOGLE_INPUT.grantedScopes + ' https://www.googleapis.com/auth/gmail.send',
    });
    expect(again.isNew).toBe(false);
    expect(again.connection.alias).toBe('personal');
    expect(decrypt(again.connection.accessTokenEnc, key)).toBe('at-2');
    expect(JSON.parse(again.connection.mailCapabilities)).toContain('send');
  });
});

describe('alias rules', () => {
  it('rejects bad shapes and duplicates', () => {
    const db = openTestDb();
    const a = upsertConnection(db, key, GOOGLE_INPUT).connection;
    const b = upsertConnection(db, key, { ...GOOGLE_INPUT, providerAccountId: 'x2', email: 'z@z.co' }).connection;
    expect(renameAlias(db, a.id, 'Bad Alias!')).toBeTruthy();
    expect(renameAlias(db, a.id, 'personal')).toBeNull();
    expect(renameAlias(db, b.id, 'personal')).toContain('already in use');
  });
});

describe('disconnect', () => {
  it('wipes tokens and blocks further use', async () => {
    const db = openTestDb();
    const conn = upsertConnection(db, key, GOOGLE_INPUT).connection;
    disconnectLocally(db, key, conn.id);
    const after = getConnection(db, conn.id)!;
    expect(after.status).toBe('disconnected');
    expect(after.refreshTokenEnc).toBeNull();
    await expect(
      getValidAccessToken(db, key, (() => {
        throw new Error('no network expected');
      }) as never, after),
    ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required');
  });
});

describe('getValidAccessToken', () => {
  it('returns the stored token while unexpired', async () => {
    const db = openTestDb();
    const conn = upsertConnection(db, key, GOOGLE_INPUT).connection;
    const token = await getValidAccessToken(db, key, (() => {
      throw new Error('no network expected');
    }) as never, conn);
    expect(token).toBe('at-1');
  });

  it('refreshes an expired token and persists the result', async () => {
    const db = openTestDb();
    saveProviderCredentials(db, key, 'google', { clientId: 'cid', clientSecret: 'sec' });
    const conn = upsertConnection(db, key, { ...GOOGLE_INPUT, expiresIn: -10 }).connection;
    const fetchFn: typeof fetch = async () =>
      new Response(JSON.stringify({ access_token: 'at-fresh', expires_in: 3600, scope: GOOGLE_INPUT.grantedScopes }), { status: 200 });
    const token = await getValidAccessToken(db, key, fetchFn, conn);
    expect(token).toBe('at-fresh');
    const stored = getConnection(db, conn.id)!;
    expect(decrypt(stored.accessTokenEnc, key)).toBe('at-fresh');
    expect(stored.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('marks needs_reconnect when the grant is dead', async () => {
    const db = openTestDb();
    saveProviderCredentials(db, key, 'google', { clientId: 'cid', clientSecret: 'sec' });
    const conn = upsertConnection(db, key, { ...GOOGLE_INPUT, expiresIn: -10 }).connection;
    const fetchFn: typeof fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    await expect(getValidAccessToken(db, key, fetchFn, conn)).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required',
    );
    expect(getConnection(db, conn.id)!.status).toBe('needs_reconnect');
  });
});
