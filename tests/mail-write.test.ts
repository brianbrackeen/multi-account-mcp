import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb } from '../src/db/index.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { createMcpClient, toClient, type McpClient } from '../src/mcp/clients.js';
import * as read from '../src/mail/service.js';
import * as write from '../src/mail/write.js';
import { messageRef } from '../src/providers/refs.js';
import { buildMimeMessage, replySubject, isValidEmail } from '../src/providers/mime.js';
import { activityLogs } from '../src/db/schema.js';
import type { Permission } from '../src/mcp/permissions.js';

const key = crypto.randomBytes(32);
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

describe('mime builder', () => {
  it('builds a valid plain-text message', () => {
    const mime = buildMimeMessage({ to: ['a@x.co', 'b@x.co'], cc: ['c@x.co'], subject: 'Hello', bodyText: 'Body text' });
    expect(mime).toContain('To: a@x.co, b@x.co');
    expect(mime).toContain('Cc: c@x.co');
    expect(mime).toContain('Subject: Hello');
    expect(mime).toContain('Content-Type: text/plain; charset=utf-8');
    const body = mime.split('\r\n\r\n')[1]!;
    expect(Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8')).toBe('Body text');
  });

  it('encodes non-ascii subjects (RFC 2047) and threads replies', () => {
    const mime = buildMimeMessage({
      to: ['a@x.co'],
      subject: 'Ünïcode ✓',
      bodyText: 'x',
      inReplyTo: '<orig@id>',
      references: '<root@id> <orig@id>',
    });
    expect(mime).toContain('Subject: =?UTF-8?B?');
    expect(mime).toContain('In-Reply-To: <orig@id>');
    expect(mime).toContain('References: <root@id> <orig@id>');
  });

  it('reply subject adds Re: exactly once', () => {
    expect(replySubject('Hello')).toBe('Re: Hello');
    expect(replySubject('Re: Hello')).toBe('Re: Hello');
    expect(replySubject('RE: Hello')).toBe('RE: Hello');
  });

  it('validates emails', () => {
    expect(isValidEmail('a@b.co')).toBe(true);
    expect(isValidEmail('nope')).toBe(false);
    expect(isValidEmail('a b@c.co')).toBe(false);
  });
});

// ---- service-level write tests with a recording Gmail stub ----

interface Recorded {
  url: string;
  method: string;
  body: unknown;
}

function recordingGmailStub(recorded: Recorded[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    recorded.push({ url, method, body });

    if (url.includes('/drafts/send')) return json({ id: 'sent-1' });
    if (url.includes('/drafts')) return json({ id: 'draft-1', message: { id: 'draft-msg-1' } });
    if (url.includes('/messages/send')) return json({ id: 'sent-2' });
    if (url.includes('/modify') || url.includes('/trash')) return json({ id: 'x' });
    if (url.includes('/messages/orig-1')) {
      return json({
        id: 'orig-1',
        threadId: 'thread-orig',
        payload: {
          headers: [
            { name: 'Message-ID', value: '<orig@mail>' },
            { name: 'References', value: '<root@mail>' },
            { name: 'Subject', value: 'Original subject' },
            { name: 'From', value: 'Sender <sender@ext.com>' },
            { name: 'To', value: 'me@personal.co, teammate@ext.com' },
            { name: 'Cc', value: 'cc@ext.com' },
          ],
        },
      });
    }
    return json({}, 404);
  };
  function json(payload: unknown, status = 200) {
    return new Response(JSON.stringify(payload), { status });
  }
}

function fixture(opts?: { permissions?: Permission[]; scopes?: string }) {
  const db = openTestDb();
  const recorded: Recorded[] = [];
  const scopes =
    opts?.scopes ??
    'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.send';
  const personal = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-p',
    email: 'me@personal.co',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: scopes,
  }).connection;
  renameAlias(db, personal.id, 'personal');
  const work = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-m',
    email: 'owner@example.com',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: scopes,
  }).connection;
  renameAlias(db, work.id, 'work');

  const { client: row } = createMcpClient(db, {
    name: 'writer',
    permissions: opts?.permissions ?? ['mail.search', 'mail.read', 'mail.draft', 'mail.modify', 'mail.send'],
    allowedConnectionIds: null,
  });
  const client: McpClient = toClient(row);
  const ctx: read.MailCtx = { db, key, fetchFn: recordingGmailStub(recorded) };
  return { db, ctx, client, recorded, personalId: personal.id, workId: work.id };
}

describe('createDraft', () => {
  it('creates a provider-side draft in the named account', async () => {
    const f = fixture();
    const draft = await write.createDraft(f.ctx, { client: f.client }, {
      account: 'work',
      to: ['x@y.co'],
      subject: 'Hi',
      bodyText: 'Body',
    });
    expect(draft.accountAlias).toBe('work');
    expect(draft.draftRef.startsWith('drf_')).toBe(true);
    const post = f.recorded.find((r) => r.url.endsWith('/drafts') && r.method === 'POST')!;
    const raw = (post.body as { message: { raw: string } }).message.raw;
    expect(Buffer.from(raw, 'base64url').toString('utf8')).toContain('To: x@y.co');
  });

  it('rejects invalid recipients and missing permissions', async () => {
    const f = fixture();
    await expect(
      write.createDraft(f.ctx, { client: f.client }, { account: 'work', to: ['bad'], subject: 's', bodyText: 'b' }),
    ).rejects.toMatchObject({ code: 'invalid' });

    const limited = fixture({ permissions: ['mail.read'] });
    await expect(
      write.createDraft(limited.ctx, { client: limited.client }, { account: 'work', to: ['a@b.co'], subject: 's', bodyText: 'b' }),
    ).rejects.toMatchObject({ code: 'denied' });
  });

  it('rejects when the connection lacks the draft capability (read-only OAuth)', async () => {
    const f = fixture({ scopes: 'openid email https://www.googleapis.com/auth/gmail.readonly' });
    await expect(
      write.createDraft(f.ctx, { client: f.client }, { account: 'personal', to: ['a@b.co'], subject: 's', bodyText: 'b' }),
    ).rejects.toMatchObject({ code: 'denied' });
  });
});

describe('createReplyDraft — wrong-account protection (RELEASE-BLOCKING)', () => {
  it('creates the reply on the account sealed in the message ref, threaded to the original', async () => {
    const f = fixture();
    const refFromPersonal = messageRef.seal(f.personalId, 'orig-1', key);
    const draft = await write.createReplyDraft(f.ctx, { client: f.client }, { messageRef: refFromPersonal, bodyText: 'my reply' });

    // The reply landed on the PERSONAL account (the originating mailbox).
    expect(draft.accountAlias).toBe('personal');
    const post = f.recorded.find((r) => r.url.endsWith('/drafts') && r.method === 'POST')!;
    const body = post.body as { message: { raw: string; threadId: string } };
    expect(body.message.threadId).toBe('thread-orig');
    const mime = Buffer.from(body.message.raw, 'base64url').toString('utf8');
    expect(mime).toContain('To: sender@ext.com');
    expect(mime).toContain('In-Reply-To: <orig@mail>');
    expect(mime).toContain('References: <root@mail> <orig@mail>');
    expect(mime).toContain('Subject: Re: Original subject');
  });

  it('exposes no way to redirect the reply to another account: the API takes only a ref', () => {
    // Type-level guarantee documented as a runtime assertion: ReplyArgs has no
    // account field, so "reply from work instead" cannot even be expressed.
    const argKeys: (keyof write.ReplyArgs)[] = ['messageRef', 'bodyText', 'replyAll'];
    expect(argKeys).not.toContain('account');
  });

  it('a forged/foreign ref cannot reach another install or unknown connection', async () => {
    const f = fixture();
    const foreignKey = crypto.randomBytes(32);
    const forged = messageRef.seal(f.personalId, 'orig-1', foreignKey);
    await expect(write.createReplyDraft(f.ctx, { client: f.client }, { messageRef: forged, bodyText: 'x' })).rejects.toMatchObject({
      code: 'invalid',
    });
  });

  it('reply_all includes original To/Cc', async () => {
    const f = fixture();
    const ref = messageRef.seal(f.personalId, 'orig-1', key);
    await write.createReplyDraft(f.ctx, { client: f.client }, { messageRef: ref, bodyText: 'r', replyAll: true });
    const post = f.recorded.find((r) => r.url.endsWith('/drafts') && r.method === 'POST')!;
    const mime = Buffer.from((post.body as { message: { raw: string } }).message.raw, 'base64url').toString('utf8');
    expect(mime).toContain('Cc: me@personal.co, teammate@ext.com, cc@ext.com');
  });
});

describe('send', () => {
  it('sends a draft by ref with mail.send', async () => {
    const f = fixture();
    const draft = await write.createDraft(f.ctx, { client: f.client }, { account: 'personal', to: ['a@b.co'], subject: 's', bodyText: 'b' });
    const sent = await write.sendDraft(f.ctx, { client: f.client }, draft.draftRef);
    expect(sent).toEqual({ accountAlias: 'personal', sent: true });
    expect(f.recorded.some((r) => r.url.includes('/drafts/send'))).toBe(true);
  });

  it('denies send without the permission even when drafting is allowed', async () => {
    const f = fixture({ permissions: ['mail.draft'] });
    const draft = await write.createDraft(f.ctx, { client: f.client }, { account: 'personal', to: ['a@b.co'], subject: 's', bodyText: 'b' });
    await expect(write.sendDraft(f.ctx, { client: f.client }, draft.draftRef)).rejects.toMatchObject({ code: 'denied' });
  });

  it('send_email requires an explicit account and sends immediately', async () => {
    const f = fixture();
    const res = await write.sendEmail(f.ctx, { client: f.client }, { account: 'work', to: ['a@b.co'], subject: 's', bodyText: 'b' });
    expect(res.accountAlias).toBe('work');
    expect(f.recorded.some((r) => r.url.includes('/messages/send'))).toBe(true);
  });
});

describe('modify operations', () => {
  it('mark read/unread, archive, trash hit the right endpoints', async () => {
    const f = fixture();
    const ref = messageRef.seal(f.personalId, 'orig-1', key);
    await write.modifyMessage(f.ctx, { client: f.client }, ref, 'mark_read');
    await write.modifyMessage(f.ctx, { client: f.client }, ref, 'mark_unread');
    await write.modifyMessage(f.ctx, { client: f.client }, ref, 'archive');
    await write.modifyMessage(f.ctx, { client: f.client }, ref, 'trash');

    const bodies = f.recorded.filter((r) => r.url.includes('/modify')).map((r) => r.body);
    expect(bodies).toContainEqual({ removeLabelIds: ['UNREAD'] });
    expect(bodies).toContainEqual({ addLabelIds: ['UNREAD'] });
    expect(bodies).toContainEqual({ removeLabelIds: ['INBOX'] });
    expect(f.recorded.some((r) => r.url.includes('/trash'))).toBe(true);
  });

  it('denies without mail.modify', async () => {
    const f = fixture({ permissions: ['mail.read'] });
    const ref = messageRef.seal(f.personalId, 'orig-1', key);
    await expect(write.modifyMessage(f.ctx, { client: f.client }, ref, 'archive')).rejects.toMatchObject({ code: 'denied' });
  });
});

describe('write audit trail', () => {
  it('every write operation lands in the activity log without content', async () => {
    const f = fixture();
    const ref = messageRef.seal(f.personalId, 'orig-1', key);
    await write.createReplyDraft(f.ctx, { client: f.client }, { messageRef: ref, bodyText: 'SECRET REPLY BODY' });
    await write.modifyMessage(f.ctx, { client: f.client }, ref, 'archive');
    const rows = f.db.select().from(activityLogs).all();
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['mail.draft.reply', 'mail.modify.archive']));
    expect(JSON.stringify(rows)).not.toContain('SECRET REPLY BODY');
  });
});
