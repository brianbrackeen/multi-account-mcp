import { describe, it, expect } from 'vitest';
import { MicrosoftMailProvider } from '../src/providers/microsoft/graph-mail.js';
import { microsoftAuthUrl, microsoftScopesForCapabilities, exchangeCode } from '../src/providers/microsoft/oauth.js';
import { ProviderError } from '../src/providers/types.js';

const token = async () => 'graph-token';

interface Recorded {
  url: string;
  method: string;
  body: unknown;
}

const GRAPH_MESSAGE = {
  id: 'AAMk1',
  conversationId: 'conv-1',
  subject: 'Board meeting',
  from: { emailAddress: { name: 'Pat', address: 'pat@corp.com' } },
  toRecipients: [{ emailAddress: { name: 'Alex', address: 'alex@corp.com' } }],
  ccRecipients: [{ emailAddress: { address: 'cc@corp.com' } }],
  receivedDateTime: '2026-08-23T15:00:00Z',
  bodyPreview: 'Agenda attached',
  isRead: false,
  hasAttachments: true,
  body: { contentType: 'html', content: '<p>Agenda</p>' },
};

function graphStub(recorded: Recorded[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    recorded.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });

    if (url.includes('/attachments')) return json({ value: [{ name: 'agenda.pdf', contentType: 'application/pdf', size: 999 }] });
    if (url.includes('/createReply')) return json({ ...GRAPH_MESSAGE, id: 'reply-draft-1' });
    if (url.includes('/send')) return new Response(null, { status: 202 });
    if (url.includes('/sendMail')) return new Response(null, { status: 202 });
    if (url.includes('/move')) return json({ ...GRAPH_MESSAGE, id: 'moved-1' });
    if (method === 'PATCH') return json(GRAPH_MESSAGE);
    if (method === 'POST' && url.endsWith('/messages')) return json({ ...GRAPH_MESSAGE, id: 'new-draft-1' });
    if (url.includes('/messages/AAMk1')) return json(GRAPH_MESSAGE);
    if (url.includes('/messages?')) return json({ value: [GRAPH_MESSAGE] });
    return json({}, 404);
  };
  function json(payload: unknown, status = 200) {
    return new Response(JSON.stringify(payload), { status });
  }
}

describe('microsoft oauth', () => {
  it('maps capabilities to Graph delegated scopes with Mail.Send separate', () => {
    const scopes = microsoftScopesForCapabilities({ mail: ['read', 'draft'] });
    expect(scopes).toContain('https://graph.microsoft.com/Mail.Read');
    expect(scopes).toContain('https://graph.microsoft.com/Mail.ReadWrite');
    expect(scopes).toContain('offline_access');
    expect(scopes).toContain('https://graph.microsoft.com/User.Read'); // identity fallback
    expect(scopes.join(' ')).not.toContain('Mail.Send');
    expect(microsoftScopesForCapabilities({ mail: ['send'] })).toContain('https://graph.microsoft.com/Mail.Send');
  });

  it('reads identity from the id_token without a Graph call (regression)', async () => {
    const { identityFromIdToken, resolveIdentity } = await import('../src/providers/microsoft/oauth.js');
    const claims = { oid: 'user-obj-1', sub: 'sub-1', preferred_username: 'alex@corp.com', tid: 't1' };
    const idToken = ['x', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'y'].join('.');

    expect(identityFromIdToken(idToken)).toEqual({ id: 'user-obj-1', email: 'alex@corp.com' });
    expect(identityFromIdToken('garbage')).toBeNull();
    // preferred_username that is not an email (some org policies) → fall through
    const noEmail = ['x', Buffer.from(JSON.stringify({ oid: 'u', preferred_username: 'ALEX' })).toString('base64url'), 'y'].join('.');
    expect(identityFromIdToken(noEmail)).toBeNull();

    // resolveIdentity never touches the network when the id_token suffices.
    const neverFetch: typeof fetch = () => {
      throw new Error('unexpected network call');
    };
    await expect(resolveIdentity(neverFetch, { accessToken: 'at', idToken })).resolves.toEqual({
      id: 'user-obj-1',
      email: 'alex@corp.com',
    });

    // ...and falls back to Graph /me when there is no usable id_token.
    const graphFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ id: 'g-1', userPrincipalName: 'b@corp.com' }), { status: 200 });
    await expect(resolveIdentity(graphFetch, { accessToken: 'at', idToken: null })).resolves.toEqual({
      id: 'g-1',
      email: 'b@corp.com',
    });
  });

  it('builds a tenant-aware authorize URL', () => {
    const url = new URL(
      microsoftAuthUrl({ clientId: 'cid', redirectUri: 'https://x.test/cb', scopes: ['openid'], state: 's', tenant: 'common' }),
    );
    expect(url.pathname).toBe('/common/oauth2/v2.0/authorize');
    expect(url.searchParams.get('state')).toBe('s');
  });

  it('classifies invalid_grant as reconnect_required', async () => {
    const fetchFn: typeof fetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    await expect(
      exchangeCode(fetchFn, { clientId: 'c', clientSecret: 's', redirectUri: 'r', code: 'x', tenant: 'common' }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required');
  });
});

describe('MicrosoftMailProvider read', () => {
  it('search without free text uses $filter and normalizes results', async () => {
    const recorded: Recorded[] = [];
    const p = new MicrosoftMailProvider(graphStub(recorded), token);
    const results = await p.search({ limit: 10, unread: true, fromDate: '2026-08-01' });
    expect(recorded[0]!.url).toContain('$filter=');
    expect(results[0]).toMatchObject({
      messageId: 'AAMk1',
      threadId: 'conv-1',
      subject: 'Board meeting',
      unread: true,
      hasAttachments: true,
      from: { name: 'Pat', address: 'pat@corp.com' },
    });
  });

  it('search with free text uses $search and post-filters', async () => {
    const recorded: Recorded[] = [];
    const p = new MicrosoftMailProvider(graphStub(recorded), token);
    const results = await p.search({ limit: 10, query: 'board', unread: true });
    expect(recorded[0]!.url).toContain('search=');
    expect(results).toHaveLength(1);
  });

  it('getMessage returns html body and attachment metadata', async () => {
    const recorded: Recorded[] = [];
    const p = new MicrosoftMailProvider(graphStub(recorded), token);
    const msg = await p.getMessage('AAMk1');
    expect(msg.bodyHtml).toBe('<p>Agenda</p>');
    expect(msg.bodyText).toBeNull();
    expect(msg.attachments).toEqual([{ filename: 'agenda.pdf', contentType: 'application/pdf', size: 999 }]);
    expect(msg.cc).toEqual([{ name: null, address: 'cc@corp.com' }]);
  });

  it('maps auth failures to reconnect_required', async () => {
    const p = new MicrosoftMailProvider(async () => new Response('{}', { status: 401 }), token);
    await expect(p.getMessage('x')).rejects.toSatisfy(
      (e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required',
    );
  });
});

describe('MicrosoftMailProvider write', () => {
  it('creates drafts, replies via createReply/createReplyAll with the body as comment', async () => {
    const recorded: Recorded[] = [];
    const p = new MicrosoftMailProvider(graphStub(recorded), token);

    const draft = await p.createDraft({ to: ['a@b.co'], cc: ['c@b.co'], subject: 'S', bodyText: 'B' });
    expect(draft.draftId).toBe('new-draft-1');
    const draftPost = recorded.find((r) => r.method === 'POST' && r.url.endsWith('/messages'))!;
    expect(draftPost.body).toMatchObject({
      subject: 'S',
      toRecipients: [{ emailAddress: { address: 'a@b.co' } }],
      ccRecipients: [{ emailAddress: { address: 'c@b.co' } }],
    });

    const reply = await p.createReplyDraft({ originalMessageId: 'AAMk1', bodyText: 'my reply' });
    expect(reply.draftId).toBe('reply-draft-1');
    const replyPost = recorded.find((r) => r.url.includes('/createReply'))!;
    expect(replyPost.url).not.toContain('createReplyAll');
    expect(replyPost.body).toEqual({ comment: 'my reply' });

    await p.createReplyDraft({ originalMessageId: 'AAMk1', bodyText: 'r', replyAll: true });
    expect(recorded.some((r) => r.url.includes('createReplyAll'))).toBe(true);
  });

  it('sends drafts and new mail, modifies read state, archives and trashes', async () => {
    const recorded: Recorded[] = [];
    const p = new MicrosoftMailProvider(graphStub(recorded), token);

    await p.sendDraft('reply-draft-1');
    expect(recorded.some((r) => r.url.includes('/messages/reply-draft-1/send'))).toBe(true);

    await p.sendEmail({ to: ['a@b.co'], subject: 'S', bodyText: 'B' });
    const sendMail = recorded.find((r) => r.url.includes('/sendMail'))!;
    expect(sendMail.body).toMatchObject({ saveToSentItems: true });

    await p.setRead('AAMk1', true);
    const patch = recorded.find((r) => r.method === 'PATCH')!;
    expect(patch.body).toEqual({ isRead: true });

    await p.archive('AAMk1');
    await p.trash('AAMk1');
    const moves = recorded.filter((r) => r.url.includes('/move')).map((r) => (r.body as { destinationId: string }).destinationId);
    expect(moves).toEqual(['archive', 'deleteditems']);
  });
});
