import { describe, it, expect } from 'vitest';
import { buildTestApp, completeSetup, extractCsrf } from './helpers.js';
import { connections } from '../src/db/schema.js';

function googleHappyFetch(): typeof fetch {
  return async (input) => {
    const url = String(input);
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'at-x',
          refresh_token: 'rt-x',
          expires_in: 3600,
          scope: 'openid email https://www.googleapis.com/auth/gmail.readonly',
        }),
        { status: 200 },
      );
    }
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) {
      return new Response(JSON.stringify({ sub: 'sub-999', email: 'owner@example.com' }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
}

async function saveGoogleCreds(agent: Awaited<ReturnType<typeof completeSetup>>['agent']) {
  const settings = await agent.get('/settings').expect(200);
  await agent
    .post('/settings/google')
    .type('form')
    .send({ _csrf: extractCsrf(settings.text), client_id: 'abc.apps.googleusercontent.com', client_secret: 'supersecretvalue' })
    .expect(302);
}

describe('settings', () => {
  it('stores google credentials after validation', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    await saveGoogleCreds(agent);
    const page = await agent.get('/settings').expect(200);
    expect(page.text).toContain('configured');
  });

  it('rejects a client id that is not a google oauth id', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    const settings = await agent.get('/settings').expect(200);
    const res = await agent
      .post('/settings/google')
      .type('form')
      .send({ _csrf: extractCsrf(settings.text), client_id: 'nope', client_secret: 'supersecretvalue' })
      .expect(302);
    expect(res.headers.location).toContain('error');
  });
});

describe('content security policy', () => {
  it('allows form submissions to redirect to the OAuth providers (regression)', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    const res = await agent.get('/accounts').expect(200);
    const csp = res.headers['content-security-policy']!;
    const formAction = csp.split(';').find((d) => d.trim().startsWith('form-action'))!;
    expect(formAction).toContain('https://accounts.google.com');
    expect(formAction).toContain('https://login.microsoftonline.com');
  });
});

describe('google connect flow', () => {
  it('redirects to google with a state parameter and requested scopes', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    await saveGoogleCreds(agent);

    const accounts = await agent.get('/accounts').expect(200);
    const res = await agent
      .post('/accounts/google/connect')
      .type('form')
      .send({ _csrf: extractCsrf(accounts.text), cap_draft: 'on' })
      .expect(302);
    const url = new URL(res.headers.location!);
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('scope')).toContain('gmail.readonly');
    expect(url.searchParams.get('scope')).toContain('gmail.compose');
    expect(url.searchParams.get('scope')).not.toContain('gmail.send');
  });

  it('completes the callback, creating a connection with an alias page', async () => {
    const { app, db } = buildTestApp(googleHappyFetch());
    const { agent } = await completeSetup(app);
    await saveGoogleCreds(agent);

    const accounts = await agent.get('/accounts').expect(200);
    const redirect = await agent
      .post('/accounts/google/connect')
      .type('form')
      .send({ _csrf: extractCsrf(accounts.text) })
      .expect(302);
    const state = new URL(redirect.headers.location!).searchParams.get('state')!;

    const cb = await agent.get(`/oauth/google/callback?code=authcode&state=${encodeURIComponent(state)}`).expect(302);
    expect(cb.headers.location).toMatch(/\/accounts\/\d+\/alias\?new=1/);

    const rows = db.select().from(connections).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.provider).toBe('google');
    expect(rows[0]!.alias).toBe('owner');
    expect(rows[0]!.accessTokenEnc).not.toContain('at-x');

    // Rename via the alias form.
    const aliasPage = await agent.get(cb.headers.location!).expect(200);
    await agent
      .post(`/accounts/${rows[0]!.id}/alias`)
      .type('form')
      .send({ _csrf: extractCsrf(aliasPage.text), alias: 'side-business' })
      .expect(302);
    const list = await agent.get('/accounts').expect(200);
    expect(list.text).toContain('side-business');
    expect(list.text).toContain('owner@example.com');
  });

  it('rejects a callback with a mismatched state', async () => {
    const { app, db } = buildTestApp(googleHappyFetch());
    const { agent } = await completeSetup(app);
    await saveGoogleCreds(agent);

    const accounts = await agent.get('/accounts').expect(200);
    await agent
      .post('/accounts/google/connect')
      .type('form')
      .send({ _csrf: extractCsrf(accounts.text) })
      .expect(302);

    const cb = await agent.get('/oauth/google/callback?code=authcode&state=WRONG').expect(302);
    expect(cb.headers.location).toContain('error');
    expect(db.select().from(connections).all()).toHaveLength(0);
  });

  it('requires a signed-in session for the callback', async () => {
    const { app } = buildTestApp(googleHappyFetch());
    await completeSetup(app);
    const request = (await import('supertest')).default;
    const res = await request(app).get('/oauth/google/callback?code=x&state=y').expect(302);
    expect(res.headers.location).toBe('/login');
  });
});
