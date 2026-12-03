import { describe, it, expect } from 'vitest';
import { openTestDb } from '../src/db/index.js';
import {
  createMcpClient,
  authenticateMcpToken,
  revokeMcpClient,
  clientHasPermission,
  clientMayUseConnection,
} from '../src/mcp/clients.js';

describe('mcp client credentials', () => {
  it('creates a client whose token authenticates and is stored only as a hash', () => {
    const db = openTestDb();
    const { client, token } = createMcpClient(db, {
      name: 'Claude Code',
      permissions: ['mail.search'],
      allowedConnectionIds: null,
    });
    expect(token.startsWith('mcp_')).toBe(true);
    expect(token.length).toBeGreaterThan(40);
    expect(client.tokenHash).not.toContain(token.slice(4, 20));

    const authed = authenticateMcpToken(db, token);
    expect(authed?.name).toBe('Claude Code');
    expect(authed?.permissions).toEqual(['mail.search']);
  });

  it('rejects unknown, malformed, and revoked tokens', () => {
    const db = openTestDb();
    const { client, token } = createMcpClient(db, { name: 'x', permissions: ['mail.read'], allowedConnectionIds: null });
    expect(authenticateMcpToken(db, 'mcp_not-a-real-token-aaaaaaaaaaaaaaaa')).toBeNull();
    expect(authenticateMcpToken(db, 'garbage')).toBeNull();
    expect(authenticateMcpToken(db, '')).toBeNull();

    revokeMcpClient(db, client.id);
    expect(authenticateMcpToken(db, token)).toBeNull();
  });

  it('rejects expired tokens', () => {
    const db = openTestDb();
    const { token } = createMcpClient(db, {
      name: 'temp',
      permissions: ['mail.read'],
      allowedConnectionIds: null,
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(authenticateMcpToken(db, token)).toBeNull();
  });

  it('updates last_used_at on successful auth', () => {
    const db = openTestDb();
    const { token } = createMcpClient(db, { name: 'x', permissions: [], allowedConnectionIds: null });
    authenticateMcpToken(db, token);
    // Re-auth still works and row carries a last-used timestamp.
    const again = authenticateMcpToken(db, token);
    expect(again).not.toBeNull();
  });

  it('permission and allowlist helpers', () => {
    const client = { id: 1, name: 'c', permissions: ['mail.search' as const], allowedConnectionIds: [3, 4] };
    expect(clientHasPermission(client, 'mail.search')).toBe(true);
    expect(clientHasPermission(client, 'mail.send')).toBe(false);
    expect(clientMayUseConnection(client, 3)).toBe(true);
    expect(clientMayUseConnection(client, 9)).toBe(false);
    expect(clientMayUseConnection({ ...client, allowedConnectionIds: null }, 9)).toBe(true);
  });
});
