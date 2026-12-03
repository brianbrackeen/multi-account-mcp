import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { buildTestApp, completeSetup, extractCsrf } from './helpers.js';

describe('setup wizard', () => {
  it('redirects everything to /setup on a fresh install', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/').expect(302);
    expect(res.headers.location).toBe('/setup');
  });

  it('completes the full wizard and lands on the dashboard', async () => {
    const { app } = buildTestApp();
    const { agent, recoveryCodes } = await completeSetup(app);
    expect(recoveryCodes).toHaveLength(10);
    const dash = await agent.get('/').expect(200);
    expect(dash.text).toContain('Dashboard');
  });

  it('rejects weak passwords and mismatches', async () => {
    const { app } = buildTestApp();
    const agent = request.agent(app);
    const page = await agent.get('/setup').expect(200);
    const csrf = extractCsrf(page.text);

    const weak = await agent
      .post('/setup/account')
      .type('form')
      .send({ _csrf: csrf, username: 'owner', email: 'b@example.com', password: 'short', password_confirm: 'short' })
      .expect(400);
    expect(weak.text).toContain('at least 12 characters');

    const mismatch = await agent
      .post('/setup/account')
      .type('form')
      .send({ _csrf: csrf, username: 'owner', email: 'b@example.com', password: 'long-enough-pass', password_confirm: 'different-pass-123' })
      .expect(400);
    expect(mismatch.text).toContain('do not match');
  });

  it('permanently disables /setup after completion', async () => {
    const { app } = buildTestApp();
    await completeSetup(app);

    // Fresh unauthenticated client: every setup route must be gone. GETs 404;
    // POSTs without a CSRF token are rejected 403 before routing
    // allows either, the requirement is that no second owner can be created.
    await request(app).get('/setup').expect(404);
    await request(app).get('/setup/totp').expect(404);
    const postAccount = await request(app).post('/setup/account').type('form').send({});
    expect([403, 404]).toContain(postAccount.status);
    const postTotp = await request(app).post('/setup/totp').type('form').send({});
    expect([403, 404]).toContain(postTotp.status);

    // And the root now goes to login, not setup.
    const res = await request(app).get('/').expect(302);
    expect(res.headers.location).toBe('/login');
  });

  it('does not create the user until TOTP is verified', async () => {
    const { app } = buildTestApp();
    const agent = request.agent(app);
    const page = await agent.get('/setup').expect(200);
    const csrf = extractCsrf(page.text);
    await agent
      .post('/setup/account')
      .type('form')
      .send({ _csrf: csrf, username: 'owner', email: 'b@example.com', password: 'long-enough-pass', password_confirm: 'long-enough-pass' })
      .expect(302);

    const totpPage = await agent.get('/setup/totp').expect(200);
    const csrf2 = extractCsrf(totpPage.text);
    await agent.post('/setup/totp').type('form').send({ _csrf: csrf2, code: '000000' }).expect(400);

    // Setup is still open — no owner exists yet.
    await request(app).get('/setup').expect(200);
  });
});
