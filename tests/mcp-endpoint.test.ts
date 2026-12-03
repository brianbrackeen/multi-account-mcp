import { describe, it, expect, afterEach } from 'vitest';
import type { Server } from 'node:http';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildTestApp, completeSetup, extractCsrf } from './helpers.js';
import { createMcpClient } from '../src/mcp/clients.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { activityLogs } from '../src/db/schema.js';

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

function gmailStub(): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.includes('/messages?')) {
      return new Response(JSON.stringify({ messages: [{ id: 'm1', threadId: 't1' }] }), { status: 200 });
    }
    if (url.includes('/messages/m1')) {
      return new Response(
        JSON.stringify({
          id: 'm1',
          threadId: 't1',
          labelIds: ['INBOX'],
          snippet: 'hello',
          internalDate: '1787000000000',
          payload: {
            headers: [
              { name: 'From', value: 'A <a@x.co>' },
              { name: 'Subject', value: 'Hello world' },
            ],
            parts: [{ mimeType: 'text/plain', body: { data: b64url('the body') } }],
          },
        }),
        { status: 200 },
      );
    }
    return new Response('{}', { status: 404 });
  };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function listen(app: Parameters<typeof request>[0]): Promise<string> {
  const server = (app as { listen: (port: number, host: string, cb: () => void) => Server }).listen(0, '127.0.0.1', () => {});
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (typeof addr === 'string' || !addr) throw new Error('no address');
  return `http://127.0.0.1:${addr.port}/mcp`;
}

function seedConnection(db: ReturnType<typeof buildTestApp>['db'], key: Buffer) {
  const conn = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-1',
    email: 'me@x.co',
    accessToken: 'token-x',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: 'openid email https://www.googleapis.com/auth/gmail.readonly',
  }).connection;
  renameAlias(db, conn.id, 'personal');
  return conn;
}

describe('MCP endpoint', () => {
  it('rejects requests without a valid bearer token', async () => {
    const { app } = buildTestApp();
    const res = await request(app)
      .post('/mcp')
      .set('accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(401);
    expect(res.body.error.message).toContain('Unauthorized');

    await request(app)
      .post('/mcp')
      .set('authorization', 'Bearer mcp_wrong-token-aaaaaaaaaaaaaaaaaaaaaa')
      .set('accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(401);
  });

  it('serves the full MCP handshake and tools over HTTP', async () => {
    const { app, db, config } = buildTestApp(gmailStub());
    seedConnection(db, config.encryptionKey);
    const { token } = createMcpClient(db, {
      name: 'e2e',
      permissions: ['mail.accounts.read', 'mail.search', 'mail.read'],
      allowedConnectionIds: null,
    });
    const url = await listen(app);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([
      'archive_message',
      'create_draft',
      'create_event',
      'create_reply_draft',
      'daily_brief',
      'find_free_time',
      'get_document',
      'get_message',
      'get_thread',
      'list_email_accounts',
      'mark_read',
      'mark_unread',
      'move_to_trash',
      'search_all',
      'search_email',
      'search_events',
      'search_files',
      'send_draft',
      'send_email',
    ]);

    const accounts = await client.callTool({ name: 'list_email_accounts', arguments: {} });
    const accountsText = (accounts.content as { type: string; text: string }[])[0]!.text;
    expect(accountsText).toContain('"personal"');

    const search = await client.callTool({ name: 'search_email', arguments: { account: 'personal' } });
    const searchText = (search.content as { type: string; text: string }[])[0]!.text;
    expect(searchText).toContain('Hello world');
    const messageRef = (JSON.parse(searchText) as { messageRef: string }[])[0]!.messageRef;

    const message = await client.callTool({ name: 'get_message', arguments: { message_ref: messageRef } });
    expect((message.content as { type: string; text: string }[])[0]!.text).toContain('the body');

    await client.close();

    const activity = db.select().from(activityLogs).all();
    expect(activity.some((a) => a.action === 'mail.search' && a.status === 'success')).toBe(true);
  });

  it('returns a clean tool error for permission denials, not a protocol error', async () => {
    const { app, db, config } = buildTestApp(gmailStub());
    seedConnection(db, config.encryptionKey);
    const { token } = createMcpClient(db, { name: 'limited', permissions: ['mail.accounts.read'], allowedConnectionIds: null });
    const url = await listen(app);

    const client = new Client({ name: 'test-client', version: '0.0.1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
    );
    const res = await client.callTool({ name: 'search_email', arguments: { account: 'personal' } });
    expect(res.isError).toBe(true);
    expect((res.content as { type: string; text: string }[])[0]!.text).toContain('mail.search');
    await client.close();
  });

  it('does not redirect /mcp to setup on a fresh install', async () => {
    const { app } = buildTestApp();
    const res = await request(app)
      .post('/mcp')
      .set('accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401); // not a 302
  });
});

describe('editing an mcp client', () => {
  it('renames and re-permissions a client without breaking its token', async () => {
    const { app, db } = buildTestApp();
    const { agent } = await completeSetup(app);
    const { createMcpClient, authenticateMcpToken } = await import('../src/mcp/clients.js');
    const { client, token } = createMcpClient(db, {
      name: 'Claude Code Mac Mini',
      permissions: ['mail.search'],
      allowedConnectionIds: null,
    });

    const editPage = await agent.get(`/clients/${client.id}/edit`).expect(200);
    expect(editPage.text).toContain('Claude Code Mac Mini');
    await agent
      .post(`/clients/${client.id}/edit`)
      .type('form')
      .send({
        _csrf: extractCsrf(editPage.text),
        name: 'Claude Code — everywhere',
        permissions: ['mail.search', 'mail.read', 'calendar.read'],
        account_scope: 'all',
        expiry_mode: 'keep',
      })
      .expect(302);

    const updated = authenticateMcpToken(db, token);
    expect(updated?.name).toBe('Claude Code — everywhere');
    expect(updated?.permissions.sort()).toEqual(['calendar.read', 'mail.read', 'mail.search']);

    const list = await agent.get('/clients').expect(200);
    expect(list.text).toContain('Claude Code — everywhere');
  });

  it('rejects an edit that removes every permission', async () => {
    const { app, db } = buildTestApp();
    const { agent } = await completeSetup(app);
    const { createMcpClient } = await import('../src/mcp/clients.js');
    const { client } = createMcpClient(db, { name: 'x', permissions: ['mail.search'], allowedConnectionIds: null });
    const editPage = await agent.get(`/clients/${client.id}/edit`).expect(200);
    const res = await agent
      .post(`/clients/${client.id}/edit`)
      .type('form')
      .send({ _csrf: extractCsrf(editPage.text), name: 'x', account_scope: 'all', expiry_mode: 'keep' })
      .expect(302);
    expect(res.headers.location).toContain('error');
  });
});

describe('clients admin UI', () => {
  it('creates a client, shows the token once, and revokes it', async () => {
    const { app, db } = buildTestApp();
    const { agent } = await completeSetup(app);

    const page = await agent.get('/clients').expect(200);
    await agent
      .post('/clients')
      .type('form')
      .send({
        _csrf: extractCsrf(page.text),
        name: 'Claude Code laptop',
        permissions: ['mail.accounts.read', 'mail.search'],
        account_scope: 'all',
        expires_days: '0',
      })
      .expect(302);

    const tokenPage = await agent.get('/clients/token').expect(200);
    const tokenMatch = tokenPage.text.match(/mcp_[A-Za-z0-9_-]{20,}/);
    expect(tokenMatch).toBeTruthy();
    expect(tokenPage.text).toContain('claude mcp add');

    // Acknowledge → token page is gone.
    await agent.post('/clients/token/ack').type('form').send({ _csrf: extractCsrf(tokenPage.text) }).expect(302);
    const gone = await agent.get('/clients/token').expect(302);
    expect(gone.headers.location).toBe('/clients');

    // Token authenticates until revoked.
    const { authenticateMcpToken } = await import('../src/mcp/clients.js');
    expect(authenticateMcpToken(db, tokenMatch![0])).not.toBeNull();
    const list = await agent.get('/clients').expect(200);
    const revokeCsrf = extractCsrf(list.text);
    const idMatch = list.text.match(/\/clients\/(\d+)\/revoke/);
    await agent.post(`/clients/${idMatch![1]}/revoke`).type('form').send({ _csrf: revokeCsrf }).expect(302);
    expect(authenticateMcpToken(db, tokenMatch![0])).toBeNull();
  });
});
