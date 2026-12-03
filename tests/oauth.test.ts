import crypto from 'node:crypto';
import type { Server } from 'node:http';
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildTestApp, completeSetup, extractCsrf } from './helpers.js';
import { authenticateMcpToken, createMcpClient } from '../src/mcp/clients.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { activityLogs, mcpClients, oauthCodes, oauthTokens, securityEvents } from '../src/db/schema.js';
import { hashSecret } from '../src/crypto/encryption.js';

// ---- fixtures: synthetic accounts, mocked providers, ChatGPT's CIMD ----

const CHATGPT_CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ISSUER = 'http://localhost:8080';
const RESOURCE = 'http://localhost:8080/mcp';
const OAUTH_ENV = { OAUTH_ENABLED: 'true' };

// Mirrors the document ChatGPT publishes at its client_id URL.
const CHATGPT_CIMD = {
  client_id: CHATGPT_CLIENT_ID,
  client_uri: 'https://chatgpt.com/',
  redirect_uris: [CHATGPT_REDIRECT],
  token_endpoint_auth_method: 'private_key_jwt',
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  client_name: 'ChatGPT',
};

const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

interface Stub {
  fetchFn: typeof fetch;
  providerTokensSeen: string[];
  cimdFetches: number;
}

function stubFetch(cimd: unknown = CHATGPT_CIMD): Stub {
  const stub: Stub = { fetchFn: undefined as never, providerTokensSeen: [], cimdFetches: 0 };
  stub.fetchFn = async (input, init) => {
    const url = String(input);
    if (url === CHATGPT_CLIENT_ID) {
      stub.cimdFetches++;
      return new Response(JSON.stringify(cimd), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.startsWith('https://gmail.googleapis.com/')) {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      stub.providerTokensSeen.push(auth.replace('Bearer ', ''));
      const id = auth.replace('Bearer tok-', '');
      if (url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: `m-${id}`, threadId: `t-${id}` }] }), { status: 200 });
      }
      if (url.includes(`/messages/m-${id}`)) {
        return new Response(
          JSON.stringify({
            id: `m-${id}`,
            threadId: `t-${id}`,
            labelIds: ['INBOX'],
            snippet: 'synthetic',
            internalDate: '1787000000000',
            payload: {
              headers: [
                { name: 'From', value: 'Sender <s@example.test>' },
                { name: 'Subject', value: `Hello from ${id}` },
              ],
              parts: [{ mimeType: 'text/plain', body: { data: b64url(`body of ${id}`) } }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    }
    throw new Error(`Unexpected network call in test: ${url}`);
  };
  return stub;
}

type App = ReturnType<typeof buildTestApp>;

// Two work accounts, a personal account, and one that must never be granted.
function seedAccounts({ db, config }: App) {
  const ids: Record<string, number> = {};
  for (const alias of ['work1', 'work2', 'personal', 'other']) {
    const conn = upsertConnection(db, config.encryptionKey, {
      provider: 'google',
      providerAccountId: `sub-${alias}`,
      email: `${alias}@example.test`,
      accessToken: `tok-${alias}`,
      refreshToken: 'rt',
      expiresIn: 3600,
      grantedScopes: 'openid email https://www.googleapis.com/auth/gmail.readonly',
    }).connection;
    renameAlias(db, conn.id, alias);
    ids[alias] = conn.id;
  }
  return ids;
}

function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function authorizeUrl(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, v);
  return `/oauth/authorize?${qs.toString()}`;
}

function goodParams(challenge: string, extra: Record<string, string | undefined> = {}) {
  return {
    client_id: CHATGPT_CLIENT_ID,
    redirect_uri: CHATGPT_REDIRECT,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'state-xyz',
    scope: 'mail.accounts.read mail.search mail.read',
    resource: RESOURCE,
    ...extra,
  };
}

function consentFields(html: string) {
  const m = html.match(/name="request_id" value="([^"]+)"/);
  if (!m) throw new Error('no consent form');
  return { request_id: m[1]!, _csrf: extractCsrf(html) };
}

// Full owner flow up to the redirect back to ChatGPT; returns the code.
async function approve(
  t: App & { agent: ReturnType<typeof request.agent> },
  ids: Record<string, number>,
  opts: { permissions?: string[]; accounts?: string[]; challenge?: string; scope?: string } = {},
) {
  const { challenge, verifier } = opts.challenge ? { challenge: opts.challenge, verifier: '' } : pkce();
  const consent = await t.agent.get(authorizeUrl(goodParams(challenge, opts.scope ? { scope: opts.scope } : {}))).expect(200);
  const res = await t.agent
    .post('/oauth/authorize/decision')
    .type('form')
    .send({
      ...consentFields(consent.text),
      decision: 'approve',
      name: 'ChatGPT',
      permissions: opts.permissions ?? ['mail.accounts.read', 'mail.search', 'mail.read'],
      accounts: (opts.accounts ?? ['work1', 'work2', 'personal']).map((a) => String(ids[a])),
      expires: '90',
    })
    .expect(302);
  const loc = new URL(res.headers.location as string);
  expect(`${loc.origin}${loc.pathname}`).toBe(CHATGPT_REDIRECT);
  expect(loc.searchParams.get('state')).toBe('state-xyz');
  expect(loc.searchParams.get('iss')).toBe(ISSUER);
  return { code: loc.searchParams.get('code')!, verifier };
}

function exchange(app: App['app'], body: Record<string, string>) {
  return request(app).post('/oauth/token').type('form').send(body);
}

async function connected(scopes?: string[]) {
  const stub = stubFetch();
  const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
  const ids = seedAccounts(t);
  const { agent } = await completeSetup(t.app);
  const ctx = { ...t, agent, ids, stub };
  const { code, verifier } = await approve(ctx, ids, scopes ? { permissions: scopes } : {});
  const tok = await exchange(t.app, {
    grant_type: 'authorization_code',
    client_id: CHATGPT_CLIENT_ID,
    code,
    code_verifier: verifier,
    redirect_uri: CHATGPT_REDIRECT,
    resource: RESOURCE,
  }).expect(200);
  return { ...ctx, tokens: tok.body as { access_token: string; refresh_token: string; scope: string; expires_in: number } };
}

function mcpCall(app: App['app'], token: string | null, method = 'tools/list') {
  const r = request(app).post('/mcp').set('accept', 'application/json, text/event-stream');
  if (token) r.set('authorization', `Bearer ${token}`);
  return r.send({ jsonrpc: '2.0', id: 1, method, params: {} });
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

async function mcpClient(app: App['app'], token: string): Promise<Client> {
  const server = (app as unknown as { listen: (p: number, h: string, cb: () => void) => Server }).listen(0, '127.0.0.1', () => {});
  servers.push(server);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (typeof addr === 'string' || !addr) throw new Error('no address');
  const client = new Client({ name: 'chatgpt-sim', version: '0.0.1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]!.text);

// ---- discovery ----

describe('OAuth discovery', () => {
  it('publishes RFC 9728 protected-resource metadata at both locations', async () => {
    const { app } = buildTestApp(stubFetch().fetchFn, OAUTH_ENV);
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
      const res = await request(app).get(path).expect(200);
      expect(res.body.resource).toBe(RESOURCE);
      expect(res.body.authorization_servers).toEqual([ISSUER]);
      expect(res.body.scopes_supported).toContain('mail.search');
    }
  });

  it('publishes RFC 8414 metadata: S256, public client, CIMD, iss — and no registration endpoint', async () => {
    const { app } = buildTestApp(stubFetch().fetchFn, OAUTH_ENV);
    const res = await request(app).get('/.well-known/oauth-authorization-server').expect(200);
    expect(res.body).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(res.body.registration_endpoint).toBeUndefined();
  });

  it('challenges unauthenticated /mcp with WWW-Authenticate pointing at the metadata', async () => {
    const { app } = buildTestApp(stubFetch().fetchFn, OAUTH_ENV);
    const none = await mcpCall(app, null).expect(401);
    expect(none.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource/mcp", scope="mail.accounts.read mail.search mail.read"`,
    );
    const bad = await mcpCall(app, 'mat_not-a-real-token').expect(401);
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
    // Static-token clients keep the pre-OAuth 401 without a discovery hint.
    const staticBad = await mcpCall(app, 'mcp_wrong-token-aaaaaaaaaaaaaaaaaaaaaa').expect(401);
    expect(staticBad.headers['www-authenticate']).toBeUndefined();
  });

  it('keeps using the last good client document when chatgpt.com is unreachable', async () => {
    let up = true;
    const stub = stubFetch();
    const flaky: typeof fetch = (input, init) => (up ? stub.fetchFn(input, init) : Promise.reject(new Error('down')));
    const { createClientResolver } = await import('../src/oauth/client-metadata.js');
    const { createLogger } = await import('../src/logger.js');
    const resolver = createClientResolver({ allowedClientIds: [CHATGPT_CLIENT_ID], fetchFn: flaky, log: createLogger('silent' as never) });
    expect((await resolver.resolve(CHATGPT_CLIENT_ID))?.redirect_uris).toEqual([CHATGPT_REDIRECT]);
    up = false;
    const realNow = Date.now;
    Date.now = () => realNow() + 11 * 60 * 1000; // past the fresh-cache window
    try {
      expect((await resolver.resolve(CHATGPT_CLIENT_ID))?.redirect_uris).toEqual([CHATGPT_REDIRECT]);
      expect(await resolver.resolve('https://evil.example/client.json')).toBeUndefined();
    } finally {
      Date.now = realNow;
    }
    // A cold resolver with the source down fails closed.
    const cold = createClientResolver({ allowedClientIds: [CHATGPT_CLIENT_ID], fetchFn: flaky, log: createLogger('silent' as never) });
    expect(await cold.resolve(CHATGPT_CLIENT_ID)).toBeUndefined();
  });

  it('mounts nothing when OAUTH_ENABLED is off (default) and /mcp behaves as before', async () => {
    const { app } = buildTestApp();
    await completeSetup(app);
    const md = await request(app).get('/.well-known/oauth-authorization-server');
    expect(md.headers['content-type'] ?? '').not.toContain('application/json');
    await request(app).post('/oauth/token').type('form').send({ grant_type: 'authorization_code' }).expect(403); // CSRF wall, no handler
    const res = await mcpCall(app, null).expect(401);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });
});

// ---- authorization request validation ----

describe('OAuth authorization request', () => {
  async function setup(cimd?: unknown) {
    const stub = stubFetch(cimd);
    const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
    const ids = seedAccounts(t);
    const { agent } = await completeSetup(t.app);
    return { ...t, agent, ids };
  }

  it('rejects unknown clients and unregistered redirect URIs without redirecting', async () => {
    const { agent } = await setup();
    const { challenge } = pkce();
    const cases = [
      { client_id: 'https://evil.example/oauth/client.json' },
      { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect/' },
      { redirect_uri: 'https://chatgpt.com/connector/oauth/abc123' },
      { redirect_uri: 'http://chatgpt.com/connector_platform_oauth_redirect' },
      { redirect_uri: 'https://evil.example/cb' },
      { redirect_uri: undefined },
    ];
    for (const extra of cases) {
      const res = await agent.get(authorizeUrl(goodParams(challenge, extra)));
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect(res.headers.location).toBeUndefined();
    }
  });

  it('rejects a metadata document that does not describe its own client_id', async () => {
    const { agent } = await setup({ ...CHATGPT_CIMD, client_id: 'https://evil.example/client.json' });
    await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(400);
  });

  it('requires PKCE S256 and redirects protocol errors back with state and iss', async () => {
    const { agent } = await setup();
    const { challenge } = pkce();
    const cases: [Record<string, string | undefined>, string][] = [
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ code_challenge_method: undefined }, 'invalid_request'],
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: 'too-short' }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
      [{ scope: 'mail.search admin' }, 'invalid_scope'],
    ];
    for (const [extra, error] of cases) {
      const res = await agent.get(authorizeUrl(goodParams(challenge, extra))).expect(302);
      const loc = new URL(res.headers.location as string);
      expect(`${loc.origin}${loc.pathname}`).toBe(CHATGPT_REDIRECT);
      expect(loc.searchParams.get('error'), JSON.stringify(extra)).toBe(error);
      expect(loc.searchParams.get('state')).toBe('state-xyz');
      expect(loc.searchParams.get('iss')).toBe(ISSUER);
    }
  });

  it('sends a logged-out owner through password + TOTP, then back to consent', async () => {
    const stub = stubFetch();
    const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
    seedAccounts(t);
    const setup = await completeSetup(t.app);
    const url = authorizeUrl(goodParams(pkce().challenge));

    const browser = request.agent(t.app);
    const first = await browser.get(url).expect(302);
    expect(first.headers.location).toBe('/login');
    const login = await browser.get('/login').expect(200);
    await browser
      .post('/login')
      .type('form')
      .send({ _csrf: extractCsrf(login.text), username: setup.username, password: setup.password })
      .expect(302);
    const totpPage = await browser.get('/login/totp').expect(200);
    const { generateSync } = await import('otplib');
    const done = await browser
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: generateSync({ secret: setup.totpSecret }) })
      .expect(302);
    expect(done.headers.location).toBe(url);
    const consent = await browser.get(url).expect(200);
    expect(consent.text).toContain('Allow ChatGPT');
  });

  it('forgets a stale post-login return address', async () => {
    const stub = stubFetch();
    const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
    const setup = await completeSetup(t.app);
    const browser = request.agent(t.app);
    await browser.get(authorizeUrl(goodParams(pkce().challenge))).expect(302);
    const { sessions } = await import('../src/db/schema.js');
    for (const row of t.db.select().from(sessions).all()) {
      const data = JSON.parse(row.data) as { returnTo?: { at: number } };
      if (data.returnTo) data.returnTo.at -= 11 * 60 * 1000;
      t.db.update(sessions).set({ data: JSON.stringify(data) }).where(eq(sessions.sid, row.sid)).run();
    }
    const login = await browser.get('/login').expect(200);
    await browser.post('/login').type('form').send({ _csrf: extractCsrf(login.text), username: setup.username, password: setup.password }).expect(302);
    const totpPage = await browser.get('/login/totp').expect(200);
    const { generateSync } = await import('otplib');
    const done = await browser
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: generateSync({ secret: setup.totpSecret }) })
      .expect(302);
    expect(done.headers.location).toBe('/');
  });

  it('requires a recent full authentication before showing consent', async () => {
    const { agent, db } = await setup();
    const { sessions } = await import('../src/db/schema.js');
    for (const row of db.select().from(sessions).all()) {
      const data = JSON.parse(row.data) as { lastAuthAt?: number };
      data.lastAuthAt = Date.now() - 60 * 60 * 1000;
      db.update(sessions).set({ data: JSON.stringify(data) }).where(eq(sessions.sid, row.sid)).run();
    }
    const res = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(302);
    expect(res.headers.location).toMatch(/^\/reauth\?next=%2Foauth%2Fauthorize/);
  });
});

// ---- consent ----

describe('OAuth consent', () => {
  async function setup() {
    const stub = stubFetch();
    const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
    const ids = seedAccounts(t);
    const { agent } = await completeSetup(t.app);
    return { ...t, agent, ids };
  }

  it('shows the client and accounts, pre-selects only read permissions and no accounts', async () => {
    const { agent } = await setup();
    const res = await agent.get(authorizeUrl(goodParams(pkce().challenge, { scope: undefined }))).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toContain("form-action 'self' https://chatgpt.com");
    expect(res.text).toContain(CHATGPT_CLIENT_ID);
    expect(res.text).toContain('work1@example.test');
    for (const p of ['mail.accounts.read', 'mail.search', 'mail.read']) {
      expect(res.text).toMatch(new RegExp(`value="${p.replace('.', '\\.')}" checked`));
    }
    for (const p of ['mail.draft', 'mail.send', 'calendar.read', 'drive.read']) {
      expect(res.text).toMatch(new RegExp(`value="${p.replace('.', '\\.')}" >`));
    }
    expect(res.text).not.toMatch(/name="accounts" value="\d+" checked/);
  });

  it('rejects a decision without a valid CSRF token', async () => {
    const { agent, db } = await setup();
    const consent = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(200);
    const { request_id } = consentFields(consent.text);
    await agent
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ request_id, decision: 'approve', name: 'x', permissions: 'mail.search', accounts: '1', expires: '90' })
      .expect(403);
    expect(db.select().from(mcpClients).all()).toHaveLength(0);
  });

  it('refuses approval with no accounts, or with permissions the app did not request', async () => {
    const { agent, ids, db } = await setup();
    const consent = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(200);
    const fields = consentFields(consent.text);
    const base = { ...fields, decision: 'approve', name: 'ChatGPT', expires: '90' };
    const noAccounts = await agent
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ ...base, permissions: ['mail.search'] })
      .expect(400);
    expect(noAccounts.text).toContain('Select the accounts');
    const again = consentFields(noAccounts.text);
    await agent
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ ...base, ...again, permissions: ['mail.search', 'mail.send'], accounts: [String(ids.work1)] })
      .expect(400);
    expect(db.select().from(mcpClients).all()).toHaveLength(0);
  });

  it('deny redirects access_denied with iss and creates nothing; the request cannot be replayed', async () => {
    const { agent, db } = await setup();
    const consent = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(200);
    const fields = consentFields(consent.text);
    const res = await agent.post('/oauth/authorize/decision').type('form').send({ ...fields, decision: 'deny' }).expect(302);
    const loc = new URL(res.headers.location as string);
    expect(loc.searchParams.get('error')).toBe('access_denied');
    expect(loc.searchParams.get('iss')).toBe(ISSUER);
    expect(loc.searchParams.get('state')).toBe('state-xyz');
    await agent.post('/oauth/authorize/decision').type('form').send({ ...fields, decision: 'approve' }).expect(400);
    expect(db.select().from(mcpClients).all()).toHaveLength(0);
  });

  it('a concurrent double submit creates exactly one grant', async () => {
    const { agent, ids, db } = await setup();
    const consent = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(200);
    const body = {
      ...consentFields(consent.text),
      decision: 'approve',
      name: 'ChatGPT',
      permissions: ['mail.search'],
      accounts: [String(ids.work1)],
      expires: '90',
    };
    const results = await Promise.all([
      agent.post('/oauth/authorize/decision').type('form').send(body),
      agent.post('/oauth/authorize/decision').type('form').send(body),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([302, 400]);
    expect(db.select().from(mcpClients).all()).toHaveLength(1);
  });

  it('does not offer a never-expiring grant', async () => {
    const { agent, ids } = await setup();
    const consent = await agent.get(authorizeUrl(goodParams(pkce().challenge))).expect(200);
    expect(consent.text).not.toContain('value="never"');
    await agent
      .post('/oauth/authorize/decision')
      .type('form')
      .send({ ...consentFields(consent.text), decision: 'approve', name: 'x', permissions: ['mail.search'], accounts: [String(ids.work1)], expires: 'never' })
      .expect(400);
  });

  it('creates an oauth grant with an explicit allowlist, not the bearer defaults', async () => {
    const t = await setup();
    await approve(t, t.ids);
    const grant = t.db.select().from(mcpClients).get()!;
    expect(grant.authType).toBe('oauth');
    expect(grant.oauthClientId).toBe(CHATGPT_CLIENT_ID);
    expect(JSON.parse(grant.permissions)).toEqual(['mail.accounts.read', 'mail.search', 'mail.read']);
    expect(JSON.parse(grant.allowedConnectionIds!)).toEqual([t.ids.work1, t.ids.work2, t.ids.personal]);
    expect(grant.expiresAt).not.toBeNull();
  });
});

// ---- token endpoint ----

describe('OAuth token endpoint', () => {
  async function withCode() {
    const stub = stubFetch();
    const t = buildTestApp(stub.fetchFn, OAUTH_ENV);
    const ids = seedAccounts(t);
    const { agent } = await completeSetup(t.app);
    const { code, verifier } = await approve({ ...t, agent }, ids);
    const body = {
      grant_type: 'authorization_code',
      client_id: CHATGPT_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: CHATGPT_REDIRECT,
      resource: RESOURCE,
    };
    return { ...t, body };
  }

  it('exchanges a code for short-lived bearer + refresh tokens', async () => {
    const { app, body, db } = await withCode();
    const res = await exchange(app, body).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.token_type).toBe('Bearer');
    expect(res.body.expires_in).toBeGreaterThan(0);
    expect(res.body.expires_in).toBeLessThanOrEqual(30 * 60);
    expect(res.body.scope).toBe('mail.accounts.read mail.search mail.read');
    expect(res.body.refresh_token).toMatch(/^mrt_/);
    // Stored hashed only.
    const rows = db.select().from(oauthTokens).all();
    expect(rows.map((r) => r.tokenHash)).toContain(hashSecret(res.body.access_token));
    expect(JSON.stringify(rows)).not.toContain(res.body.access_token);
    expect(rows.every((r) => r.resource === RESOURCE)).toBe(true);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const { app, body } = await withCode();
    const res = await exchange(app, { ...body, code_verifier: pkce().verifier }).expect(400);
    expect(res.body.error).toBe('invalid_grant');
    await exchange(app, body).expect(200); // the code survives a failed PKCE attempt
  });

  it('rejects redirect_uri mismatch or omission, wrong client, and wrong resource', async () => {
    for (const [patch, error] of [
      [{ redirect_uri: 'https://chatgpt.com/other' }, 'invalid_grant'],
      [{ redirect_uri: undefined }, 'invalid_grant'],
      [{ client_id: 'https://evil.example/client.json' }, 'invalid_client'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ] as [Record<string, string | undefined>, string][]) {
      const { app, body } = await withCode();
      const sent = Object.fromEntries(Object.entries({ ...body, ...patch }).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const res = await exchange(app, sent).expect(400);
      expect(res.body.error, JSON.stringify(patch)).toBe(error);
    }
  });

  it('rejects an expired code', async () => {
    const { app, body, db } = await withCode();
    db.update(oauthCodes).set({ expiresAt: new Date(Date.now() - 1000) }).run();
    const res = await exchange(app, body).expect(400);
    expect(res.body.error).toBe('invalid_grant');
  });

  it('treats code reuse as compromise: second use fails and first tokens are revoked', async () => {
    const { app, body, db } = await withCode();
    const first = await exchange(app, body).expect(200);
    await mcpCall(app, first.body.access_token).expect(200);
    const second = await exchange(app, body).expect(400);
    expect(second.body.error).toBe('invalid_grant');
    await mcpCall(app, first.body.access_token).expect(401);
    await exchange(app, { grant_type: 'refresh_token', client_id: CHATGPT_CLIENT_ID, refresh_token: first.body.refresh_token }).expect(400);
    expect(db.select().from(securityEvents).all().some((e) => e.type === 'oauth_code_replayed')).toBe(true);
  });
});

// ---- refresh, expiry, revocation ----

describe('OAuth refresh and revocation', () => {
  const refresh = (app: App['app'], token: string, extra: Record<string, string> = {}) =>
    exchange(app, { grant_type: 'refresh_token', client_id: CHATGPT_CLIENT_ID, refresh_token: token, ...extra });

  it('rotates refresh tokens and detects replay by revoking the family', async () => {
    const { app, tokens, db } = await connected();
    const next = await refresh(app, tokens.refresh_token, { resource: RESOURCE }).expect(200);
    expect(next.body.refresh_token).not.toBe(tokens.refresh_token);
    await mcpCall(app, next.body.access_token).expect(200);
    await mcpCall(app, tokens.access_token).expect(401); // rotated-away access token

    const replay = await refresh(app, tokens.refresh_token).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
    await mcpCall(app, next.body.access_token).expect(401);
    await refresh(app, next.body.refresh_token).expect(400);
    expect(db.select().from(securityEvents).all().some((e) => e.type === 'oauth_refresh_replayed')).toBe(true);
  });

  it('never widens scope on refresh', async () => {
    const { app, tokens } = await connected();
    const wide = await refresh(app, tokens.refresh_token, { scope: 'mail.search mail.send' }).expect(400);
    expect(wide.body.error).toBe('invalid_scope');
  });

  it('may narrow scope on refresh', async () => {
    const { app, tokens } = await connected();
    const narrow = await refresh(app, tokens.refresh_token, { scope: 'mail.search' }).expect(200);
    expect(narrow.body.scope).toBe('mail.search');
  });

  it('rejects expired access and refresh tokens', async () => {
    const { app, tokens, db } = await connected();
    db.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthTokens.tokenHash, hashSecret(tokens.access_token))).run();
    await mcpCall(app, tokens.access_token).expect(401);
    db.update(oauthTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(oauthTokens.tokenHash, hashSecret(tokens.refresh_token))).run();
    await refresh(app, tokens.refresh_token).expect(400);
  });

  it('stops access and refresh when the grant expires', async () => {
    const { app, tokens, db } = await connected();
    db.update(mcpClients).set({ expiresAt: new Date(Date.now() - 1000) }).run();
    await mcpCall(app, tokens.access_token).expect(401);
    await refresh(app, tokens.refresh_token).expect(400);
  });

  it('revoking the grant in the admin UI stops access and refresh immediately', async () => {
    const { app, tokens, agent, db } = await connected();
    await mcpCall(app, tokens.access_token).expect(200);
    const list = await agent.get('/clients').expect(200);
    expect(list.text).toContain('OAuth');
    const grant = db.select().from(mcpClients).get()!;
    await agent.post(`/clients/${grant.id}/revoke`).type('form').send({ _csrf: extractCsrf(list.text) }).expect(302);
    await mcpCall(app, tokens.access_token).expect(401);
    const res = await refresh(app, tokens.refresh_token).expect(400);
    expect(res.body.error).toBe('invalid_grant');
    expect(db.select().from(oauthTokens).all().every((r) => r.revokedAt)).toBe(true);
  });

  it('a revoked grant row alone is enough to stop access and refresh', async () => {
    const { app, tokens, db } = await connected();
    db.update(mcpClients).set({ revokedAt: new Date() }).run(); // tokens untouched
    await mcpCall(app, tokens.access_token).expect(401);
    await refresh(app, tokens.refresh_token).expect(400);
  });

  it('RFC 7009 revocation of the refresh token kills the whole family', async () => {
    const { app, tokens } = await connected();
    await request(app)
      .post('/oauth/revoke')
      .type('form')
      .send({ client_id: CHATGPT_CLIENT_ID, token: tokens.refresh_token, token_type_hint: 'refresh_token' })
      .expect(200);
    await mcpCall(app, tokens.access_token).expect(401);
    await refresh(app, tokens.refresh_token).expect(400);
  });

  it('rejects an access token minted for a different audience', async () => {
    const { app, tokens, db } = await connected();
    db.update(oauthTokens).set({ resource: 'https://other.example/mcp' }).run();
    await mcpCall(app, tokens.access_token).expect(401);
  });
});

// ---- enforcement on /mcp ----

describe('OAuth grant enforcement on /mcp', () => {
  it('lists only permitted tools and only the granted accounts', async () => {
    const { app, tokens } = await connected();
    const client = await mcpClient(app, tokens.access_token);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      'daily_brief',
      'get_message',
      'get_thread',
      'list_email_accounts',
      'search_all',
      'search_email',
    ]);
    const search = tools.find((t) => t.name === 'search_email')!;
    expect(search.annotations?.readOnlyHint).toBe(true);
    expect(search._meta?.securitySchemes).toEqual([{ type: 'oauth2', scopes: ['mail.search'] }]);

    const accounts = JSON.parse(text(await client.callTool({ name: 'list_email_accounts', arguments: {} }))) as { alias: string }[];
    expect(accounts.map((a) => a.alias).sort()).toEqual(['personal', 'work1', 'work2']);
    await client.close();
  });

  it('never touches a non-granted account, even with account="all" or by alias', async () => {
    const { app, tokens, stub } = await connected();
    const client = await mcpClient(app, tokens.access_token);
    const all = await client.callTool({ name: 'search_email', arguments: { account: 'all' } });
    expect(all.isError).toBeFalsy();
    const other = await client.callTool({ name: 'search_email', arguments: { account: 'other' } });
    expect(other.isError).toBe(true);
    expect(text(other)).toContain('No connected account with alias "other"');
    expect(stub.providerTokensSeen).not.toContain('tok-other');
    expect(new Set(stub.providerTokensSeen)).toEqual(new Set(['tok-work1', 'tok-work2', 'tok-personal']));

    // Reading a message works through its ref and returns content.
    const refs = JSON.parse(text(all)) as { messageRef: string; account: string }[];
    const msg = await client.callTool({ name: 'get_message', arguments: { message_ref: refs[0]!.messageRef } });
    expect(text(msg)).toContain('body of');
    await client.close();
  });

  it('denies tools outside the grant even if called directly', async () => {
    const { app, tokens, db } = await connected();
    const client = await mcpClient(app, tokens.access_token);
    const draft = await client.callTool({
      name: 'create_draft',
      arguments: { account: 'work1', to: ['x@example.test'], subject: 's', body_text: 'b' },
    });
    expect(draft.isError).toBe(true);
    const send = await client.callTool({
      name: 'send_email',
      arguments: { account: 'work1', to: ['x@example.test'], subject: 's', body_text: 'b' },
    });
    expect(send.isError).toBe(true);
    await client.close();
    expect(db.select().from(activityLogs).all().some((a) => a.action.startsWith('mail.send'))).toBe(false);
  });

  it('applies owner reductions to the grant immediately (permissions ∩ scope)', async () => {
    const { app, tokens, db } = await connected();
    db.update(mcpClients).set({ permissions: JSON.stringify(['mail.accounts.read']) }).run();
    const client = await mcpClient(app, tokens.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['list_email_accounts']);
    const res = await client.callTool({ name: 'search_email', arguments: { account: 'work1' } });
    expect(res.isError).toBe(true);
    await client.close();
  });

  it('a token scope narrower than the grant limits access', async () => {
    const { app, tokens } = await connected();
    const narrow = await exchange(app, {
      grant_type: 'refresh_token',
      client_id: CHATGPT_CLIENT_ID,
      refresh_token: tokens.refresh_token,
      scope: 'mail.accounts.read',
    }).expect(200);
    const client = await mcpClient(app, narrow.body.access_token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['list_email_accounts']);
    await client.close();
  });

  it('edits to an oauth grant cannot switch it to all accounts', async () => {
    const { agent, db } = await connected();
    const grant = db.select().from(mcpClients).get()!;
    const page = await agent.get(`/clients/${grant.id}/edit`).expect(200);
    expect(page.text).not.toContain('value="all"');
    const res = await agent
      .post(`/clients/${grant.id}/edit`)
      .type('form')
      .send({ _csrf: extractCsrf(page.text), name: 'x', permissions: ['mail.search'], account_scope: 'all', expiry_mode: 'keep' })
      .expect(302);
    expect(res.headers.location).toContain('error');
    expect(db.select().from(mcpClients).get()!.allowedConnectionIds).toBe(grant.allowedConnectionIds);
  });

  it('keeps secrets out of the database, security events, and activity log', async () => {
    const { db, tokens } = await connected();
    const dump = JSON.stringify([
      db.select().from(oauthTokens).all(),
      db.select().from(oauthCodes).all(),
      db.select().from(securityEvents).all(),
      db.select().from(activityLogs).all(),
    ]);
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
  });
});

// ---- existing bearer clients ----

describe('bearer-token compatibility with OAuth enabled', () => {
  it('existing mcp_ clients keep their full tool list, allowlist semantics, and revocation', async () => {
    const { app, db, ids } = await connected();
    const { client: row, token } = createMcpClient(db, {
      name: 'Claude Code',
      permissions: ['mail.accounts.read', 'mail.search', 'mail.read', 'mail.draft'],
      allowedConnectionIds: null,
    });
    const client = await mcpClient(app, token);
    expect((await client.listTools()).tools).toHaveLength(19);
    const accounts = JSON.parse(text(await client.callTool({ name: 'list_email_accounts', arguments: {} }))) as { alias: string }[];
    expect(accounts.map((a) => a.alias).sort()).toEqual(['other', 'personal', 'work1', 'work2']);
    await client.close();
    expect(ids.other).toBeDefined();

    const { revokeMcpClient } = await import('../src/mcp/clients.js');
    revokeMcpClient(db, row.id);
    await mcpCall(app, token).expect(401);
  });

  it('an OAuth grant row can never be used as a static bearer token', async () => {
    const { db } = await connected();
    const grant = db.select().from(mcpClients).get()!;
    expect(grant.authType).toBe('oauth');
    // Even a token whose hash matched the placeholder would be refused.
    db.update(mcpClients).set({ tokenHash: hashSecret('mcp_forged-token-for-oauth-grant-xx') }).run();
    expect(authenticateMcpToken(db, 'mcp_forged-token-for-oauth-grant-xx')).toBeNull();
  });
});
