import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb } from '../src/db/index.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { createMcpClient, toClient, type McpClient } from '../src/mcp/clients.js';
import * as composed from '../src/composed/service.js';
import type { MailCtx } from '../src/mail/service.js';
import type { Permission } from '../src/mcp/permissions.js';

const key = crypto.randomBytes(32);
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

const FULL_SCOPES =
  'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly';

function stubFetch(): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.includes('gmail') && url.includes('/messages?')) {
      return json({ messages: [{ id: 'm1', threadId: 't1' }] });
    }
    if (url.includes('gmail') && url.includes('/messages/m1')) {
      return json({
        id: 'm1',
        threadId: 't1',
        labelIds: ['UNREAD'],
        snippet: 'about the plan',
        internalDate: '1787000000000',
        payload: {
          headers: [
            { name: 'From', value: 'a@x.co' },
            { name: 'Subject', value: 'The plan' },
          ],
          parts: [{ mimeType: 'text/plain', body: { data: b64url('body') } }],
        },
      });
    }
    if (url.includes('calendar/v3') && url.includes('/events?')) {
      return json({
        items: [{ id: 'ev1', summary: 'Plan review', start: { dateTime: '2026-08-24T15:00:00Z' }, end: { dateTime: '2026-08-24T16:00:00Z' } }],
      });
    }
    if (url.includes('drive/v3') && url.includes('/files?')) {
      return json({ files: [{ id: 'f1', name: 'Plan.doc', mimeType: 'application/vnd.google-apps.document', modifiedTime: '2026-08-20T00:00:00Z' }] });
    }
    return json({}, 404);
  };
  function json(payload: unknown, status = 200) {
    return new Response(JSON.stringify(payload), { status });
  }
}

function fixture(permissions: Permission[]) {
  const db = openTestDb();
  const conn = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-1',
    email: 'me@x.co',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: FULL_SCOPES,
  }).connection;
  renameAlias(db, conn.id, 'personal');
  const { client: row } = createMcpClient(db, { name: 'c', permissions, allowedConnectionIds: null });
  const client: McpClient = toClient(row);
  const ctx: MailCtx = { db, key, fetchFn: stubFetch() };
  return { ctx, client };
}

describe('search_all', () => {
  it('searches every permitted domain and reports the rest as skipped', async () => {
    const full = fixture(['mail.search', 'mail.read', 'calendar.read', 'drive.read']);
    const result = await composed.searchAll(full.ctx, { client: full.client }, { query: 'plan' });
    expect(result.searched.sort()).toEqual(['events', 'files', 'mail']);
    expect(result.skipped).toEqual([]);
    expect(result.mail[0]!.subject).toBe('The plan');
    expect(result.files[0]!.name).toBe('Plan.doc');
    expect(result.events[0]!.title).toBe('Plan review');
  });

  it('skips unpermitted domains without failing', async () => {
    const mailOnly = fixture(['mail.search']);
    const result = await composed.searchAll(mailOnly.ctx, { client: mailOnly.client }, { query: 'plan' });
    expect(result.searched).toEqual(['mail']);
    expect(result.skipped.map((s) => s.domain).sort()).toEqual(['events', 'files']);
    expect(result.files).toEqual([]);
  });

  it('rejects empty queries', async () => {
    const f = fixture(['mail.search']);
    await expect(composed.searchAll(f.ctx, { client: f.client }, { query: ' ' })).rejects.toMatchObject({ code: 'invalid' });
  });
});

describe('daily_brief', () => {
  it('returns unread mail and events for the window', async () => {
    const f = fixture(['mail.search', 'calendar.read']);
    const brief = await composed.dailyBrief(f.ctx, { client: f.client }, {
      dayStart: '2026-08-24T06:00:00-06:00',
      dayEnd: '2026-08-25T00:00:00-06:00',
    });
    expect(brief.included.sort()).toEqual(['events', 'unread_mail']);
    expect(brief.unread_mail[0]!.unread).toBe(true);
    expect(brief.events[0]!.title).toBe('Plan review');
  });

  it('degrades to permitted sections only', async () => {
    const f = fixture(['calendar.read']);
    const brief = await composed.dailyBrief(f.ctx, { client: f.client }, {
      dayStart: '2026-08-24T06:00:00Z',
      dayEnd: '2026-08-25T00:00:00Z',
    });
    expect(brief.included).toEqual(['events']);
    expect(brief.skipped[0]!.section).toBe('unread_mail');
  });

  it('validates the window', async () => {
    const f = fixture(['mail.search']);
    await expect(
      composed.dailyBrief(f.ctx, { client: f.client }, { dayStart: '2026-08-25T00:00:00Z', dayEnd: '2026-08-24T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'invalid' });
    await expect(
      composed.dailyBrief(f.ctx, { client: f.client }, { dayStart: 'not-a-date', dayEnd: '2026-08-24T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });
});
