import { describe, it, expect } from 'vitest';
import { GoogleMailProvider, buildGmailQuery, parseAddressList } from '../src/providers/google/gmail.js';
import { ProviderError } from '../src/providers/types.js';

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

function fetchRouter(routes: Record<string, unknown | ((url: string) => unknown)>): typeof fetch {
  return async (input) => {
    const url = String(input);
    for (const [needle, body] of Object.entries(routes)) {
      if (url.includes(needle)) {
        const payload = typeof body === 'function' ? (body as (u: string) => unknown)(url) : body;
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    }
    return new Response('{}', { status: 404 });
  };
}

const token = async () => 'test-token';

const FULL_MESSAGE = {
  id: 'm1',
  threadId: 't1',
  labelIds: ['UNREAD', 'INBOX'],
  snippet: 'Hey there',
  internalDate: '1787000000000',
  payload: {
    mimeType: 'multipart/mixed',
    headers: [
      { name: 'From', value: 'Sam Example <sam@example.com>' },
      { name: 'To', value: '"Alex B" <alex@example.com>, other@example.com' },
      { name: 'Cc', value: 'cc@example.com' },
      { name: 'Subject', value: 'Quarterly numbers' },
      { name: 'Date', value: 'Sun, 23 Aug 2026 10:00:00 -0600' },
    ],
    parts: [
      {
        mimeType: 'multipart/alternative',
        parts: [
          { mimeType: 'text/plain', body: { data: b64url('plain body') } },
          { mimeType: 'text/html', body: { data: b64url('<p>html body</p>') } },
        ],
      },
      {
        mimeType: 'application/pdf',
        filename: 'numbers.pdf',
        body: { attachmentId: 'att1', size: 12345 },
      },
    ],
  },
};

describe('buildGmailQuery', () => {
  it('folds structured params into Gmail query syntax', () => {
    expect(
      buildGmailQuery({ query: 'from:sam', fromDate: '2026-08-17', toDate: '2026-08-23', unread: true, folder: 'inbox', limit: 10 }),
    ).toBe('from:sam after:2026/08/17 before:2026/08/23 is:unread in:inbox');
    expect(buildGmailQuery({ limit: 10 })).toBe('');
  });
});

describe('parseAddressList', () => {
  it('handles names, quoted names, and bare addresses', () => {
    expect(parseAddressList('Sam Example <sam@example.com>')).toEqual([{ name: 'Sam Example', address: 'sam@example.com' }]);
    expect(parseAddressList('"B, Alex" <b@example.com>, plain@example.com')).toEqual([
      { name: 'B, Alex', address: 'b@example.com' },
      { name: null, address: 'plain@example.com' },
    ]);
    expect(parseAddressList('')).toEqual([]);
  });
});

describe('GoogleMailProvider', () => {
  it('search lists ids then hydrates metadata', async () => {
    const fetchFn = fetchRouter({
      '/messages?': { messages: [{ id: 'm1', threadId: 't1' }] },
      '/messages/m1': FULL_MESSAGE,
    });
    const provider = new GoogleMailProvider(fetchFn, token);
    const results = await provider.search({ limit: 5, unread: true });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      messageId: 'm1',
      threadId: 't1',
      subject: 'Quarterly numbers',
      unread: true,
      hasAttachments: true,
      from: { name: 'Sam Example', address: 'sam@example.com' },
    });
  });

  it('getMessage extracts both bodies and attachment metadata only', async () => {
    const provider = new GoogleMailProvider(fetchRouter({ '/messages/m1': FULL_MESSAGE }), token);
    const msg = await provider.getMessage('m1');
    expect(msg.bodyText).toBe('plain body');
    expect(msg.bodyHtml).toBe('<p>html body</p>');
    expect(msg.cc).toEqual([{ name: null, address: 'cc@example.com' }]);
    expect(msg.attachments).toEqual([{ filename: 'numbers.pdf', contentType: 'application/pdf', size: 12345 }]);
  });

  it('getThread normalizes every message', async () => {
    const provider = new GoogleMailProvider(
      fetchRouter({ '/threads/t1': { id: 't1', messages: [FULL_MESSAGE, { ...FULL_MESSAGE, id: 'm2' }] } }),
      token,
    );
    const thread = await provider.getThread('t1');
    expect(thread.subject).toBe('Quarterly numbers');
    expect(thread.messages.map((m) => m.messageId)).toEqual(['m1', 'm2']);
  });

  it('maps 401 to reconnect_required', async () => {
    const fetchFn: typeof fetch = async () => new Response('{}', { status: 401 });
    const provider = new GoogleMailProvider(fetchFn, token);
    await expect(provider.getMessage('x')).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required',
    );
  });

  it('maps 429 to rate_limit', async () => {
    const fetchFn: typeof fetch = async () => new Response('{}', { status: 429 });
    const provider = new GoogleMailProvider(fetchFn, token);
    await expect(provider.search({ limit: 1 })).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderError && e.category === 'rate_limit',
    );
  });
});
