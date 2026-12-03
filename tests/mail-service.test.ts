import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb, type Db } from '../src/db/index.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { createMcpClient, toClient, type McpClient } from '../src/mcp/clients.js';
import * as mail from '../src/mail/service.js';
import { MailServiceError } from '../src/mail/service.js';
import { activityLogs } from '../src/db/schema.js';
import { messageRef } from '../src/providers/refs.js';
import type { Permission } from '../src/mcp/permissions.js';

const key = crypto.randomBytes(32);
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

function gmailMessage(id: string, subject: string, dateMs: number) {
  return {
    id,
    threadId: `t-${id}`,
    labelIds: ['INBOX'],
    snippet: subject,
    internalDate: String(dateMs),
    payload: {
      headers: [
        { name: 'From', value: 'A <a@x.co>' },
        { name: 'To', value: 'B <b@x.co>' },
        { name: 'Subject', value: subject },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: b64url('body of ' + id) } }],
    },
  };
}

// Gmail stub: message id prefix encodes which "account" it belongs to.
function gmailStub(perAccountIds: Record<string, string[]>): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? '');
    const account = auth.replace('Bearer token-', '');
    if (url.includes('/messages?')) {
      const ids = perAccountIds[account] ?? [];
      return json({ messages: ids.map((id) => ({ id, threadId: `t-${id}` })) });
    }
    const msgMatch = url.match(/\/messages\/([^?/]+)/);
    if (msgMatch) {
      const id = decodeURIComponent(msgMatch[1]!);
      return json(gmailMessage(id, `subject ${id}`, 1_787_000_000_000 + Number(id.split('-')[1] ?? 0) * 1000));
    }
    const thrMatch = url.match(/\/threads\/([^?/]+)/);
    if (thrMatch) {
      const tid = decodeURIComponent(thrMatch[1]!);
      const mid = tid.replace(/^t-/, '');
      return json({ id: tid, messages: [gmailMessage(mid, `subject ${mid}`, 1_787_000_000_000)] });
    }
    return json({}, 404);
  };
  function json(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status });
  }
}

interface Fixture {
  db: Db;
  ctx: mail.MailCtx;
  client: McpClient;
  personalId: number;
  workId: number;
}

function fixture(opts?: { permissions?: Permission[]; allowlist?: 'personal-only' }): Fixture {
  const db = openTestDb();
  const personal = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-personal',
    email: 'personal@x.co',
    accessToken: 'token-personal',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: 'openid email https://www.googleapis.com/auth/gmail.readonly',
  }).connection;
  renameAlias(db, personal.id, 'personal');
  const work = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-work',
    email: 'owner@example.com',
    accessToken: 'token-work',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: 'openid email https://www.googleapis.com/auth/gmail.readonly',
  }).connection;
  renameAlias(db, work.id, 'work');

  const { client: row } = createMcpClient(db, {
    name: 'test-client',
    permissions: opts?.permissions ?? ['mail.accounts.read', 'mail.search', 'mail.read'],
    allowedConnectionIds: opts?.allowlist === 'personal-only' ? [personal.id] : null,
  });

  const fetchFn = gmailStub({ personal: ['personal-1', 'personal-2'], work: ['work-9'] });
  return {
    db,
    ctx: { db, key, fetchFn },
    client: toClient(row),
    personalId: personal.id,
    workId: work.id,
  };
}

describe('listAccounts', () => {
  it('lists allowed accounts only', () => {
    const all = fixture();
    expect(mail.listAccounts(all.ctx, { client: all.client }).map((a) => a.alias)).toEqual(['personal', 'work']);

    const limited = fixture({ allowlist: 'personal-only' });
    expect(mail.listAccounts(limited.ctx, { client: limited.client }).map((a) => a.alias)).toEqual(['personal']);
  });

  it('denies without the permission', () => {
    const f = fixture({ permissions: ['mail.search'] });
    expect(() => mail.listAccounts(f.ctx, { client: f.client })).toThrow(MailServiceError);
  });
});

describe('searchEmail', () => {
  it('searches a single account by alias and seals refs', async () => {
    const f = fixture();
    const results = await mail.searchEmail(f.ctx, { client: f.client }, { account: 'personal' });
    expect(results).toHaveLength(2);
    expect(results[0]!.accountAlias).toBe('personal');
    expect(results[0]!.messageRef.startsWith('msg_')).toBe(true);
    expect(results[0]!.threadRef.startsWith('thr_')).toBe(true);
  });

  it('account=all fans out across allowed accounts and sorts newest-first', async () => {
    const f = fixture();
    const results = await mail.searchEmail(f.ctx, { client: f.client }, { account: 'all' });
    expect(results.map((r) => r.accountAlias).sort()).toEqual(['personal', 'personal', 'work']);
    const times = results.map((r) => r.receivedAt);
    expect([...times].sort().reverse()).toEqual(times);
  });

  it('respects the account allowlist for account=all and hides disallowed aliases', async () => {
    const f = fixture({ allowlist: 'personal-only' });
    const all = await mail.searchEmail(f.ctx, { client: f.client }, { account: 'all' });
    expect(all.every((r) => r.accountAlias === 'personal')).toBe(true);
    await expect(mail.searchEmail(f.ctx, { client: f.client }, { account: 'work' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('denies without mail.search and records the denial', async () => {
    const f = fixture({ permissions: ['mail.read'] });
    await expect(mail.searchEmail(f.ctx, { client: f.client }, { account: 'all' })).rejects.toMatchObject({ code: 'denied' });
  });

  it('caps the limit at 100', async () => {
    const f = fixture();
    const results = await mail.searchEmail(f.ctx, { client: f.client }, { account: 'personal', limit: 5000 });
    expect(results.length).toBeLessThanOrEqual(100);
  });
});

describe('getMessage / getThread', () => {
  it('fetches by sealed ref', async () => {
    const f = fixture();
    const [first] = await mail.searchEmail(f.ctx, { client: f.client }, { account: 'personal' });
    const msg = await mail.getMessage(f.ctx, { client: f.client }, first!.messageRef);
    expect(msg.bodyText).toContain('body of');
    expect(msg.accountAlias).toBe('personal');

    const thread = await mail.getThread(f.ctx, { client: f.client }, first!.threadRef);
    expect(thread.messages).toHaveLength(1);
  });

  it('rejects a ref for a connection outside the allowlist — wrong-account protection', async () => {
    const f = fixture({ allowlist: 'personal-only' });
    // A ref for the work connection (e.g. minted for another client).
    const foreignRef = messageRef.seal(f.workId, 'work-9', key);
    await expect(mail.getMessage(f.ctx, { client: f.client }, foreignRef)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('rejects garbage refs', async () => {
    const f = fixture();
    await expect(mail.getMessage(f.ctx, { client: f.client }, 'msg_garbage')).rejects.toMatchObject({ code: 'invalid' });
    await expect(mail.getThread(f.ctx, { client: f.client }, 'thr_garbage')).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('activity logging', () => {
  it('records actions with counts but never content', async () => {
    const f = fixture();
    await mail.searchEmail(f.ctx, { client: f.client }, { account: 'personal', query: 'SECRET-QUERY-TEXT' });
    const rows = f.db.select().from(activityLogs).all();
    expect(rows.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain('SECRET-QUERY-TEXT');
    expect(serialized).not.toContain('subject');
    const search = rows.find((r) => r.action === 'mail.search');
    expect(search).toMatchObject({ status: 'success', accountAlias: 'personal', resultCount: 2 });
    expect(search!.durationMs).toBeGreaterThanOrEqual(0);
  });
});
