import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { generateSync } from 'otplib';
import { eq } from 'drizzle-orm';
import { buildTestApp, completeSetup, extractCsrf } from './helpers.js';
import { securityEvents } from '../src/db/schema.js';

async function loginPasswordStep(app: Parameters<typeof request.agent>[0], username: string, password: string) {
  const agent = request.agent(app);
  const page = await agent.get('/login').expect(200);
  const csrf = extractCsrf(page.text);
  const res = await agent.post('/login').type('form').send({ _csrf: csrf, username, password });
  return { agent, res };
}

describe('login', () => {
  it('signs in with password + TOTP', async () => {
    const { app } = buildTestApp();
    const { username, password, totpSecret } = await completeSetup(app);

    const { agent, res } = await loginPasswordStep(app, username, password);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/login/totp');

    const totpPage = await agent.get('/login/totp').expect(200);
    const csrf = extractCsrf(totpPage.text);
    await agent
      .post('/login/totp')
      .type('form')
      .send({ _csrf: csrf, code: generateSync({ secret: totpSecret }) })
      .expect(302);

    await agent.get('/').expect(200);
  });

  it('rejects a bad password and records a security event', async () => {
    const { app, db } = buildTestApp();
    const { username } = await completeSetup(app);
    const { res } = await loginPasswordStep(app, username, 'wrong-password-123');
    expect(res.status).toBe(401);

    const events = db.select().from(securityEvents).where(eq(securityEvents.type, 'login_failed')).all();
    expect(events.length).toBeGreaterThan(0);
  });

  it('rejects a bad TOTP code without granting a session', async () => {
    const { app } = buildTestApp();
    const { username, password } = await completeSetup(app);
    const { agent } = await loginPasswordStep(app, username, password);

    const totpPage = await agent.get('/login/totp').expect(200);
    const csrf = extractCsrf(totpPage.text);
    await agent.post('/login/totp').type('form').send({ _csrf: csrf, code: '000000' }).expect(401);

    const res = await agent.get('/').expect(302);
    expect(res.headers.location).toBe('/login');
  });

  it('accepts a recovery code exactly once', async () => {
    const { app } = buildTestApp();
    const { username, password, recoveryCodes } = await completeSetup(app);

    // First use succeeds.
    let { agent } = await loginPasswordStep(app, username, password);
    let totpPage = await agent.get('/login/totp').expect(200);
    await agent
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: recoveryCodes[0]! })
      .expect(302);
    await agent.get('/').expect(200);

    // Reusing the same code fails.
    ({ agent } = await loginPasswordStep(app, username, password));
    totpPage = await agent.get('/login/totp').expect(200);
    await agent
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: recoveryCodes[0]! })
      .expect(401);
  });

  it('rate-limits repeated password failures', async () => {
    const { app } = buildTestApp();
    const { username } = await completeSetup(app);

    const agent = request.agent(app);
    const page = await agent.get('/login').expect(200);
    const csrf = extractCsrf(page.text);

    let sawTooMany = false;
    for (let i = 0; i < 12; i++) {
      const res = await agent.post('/login').type('form').send({ _csrf: csrf, username, password: 'nope-nope-nope' });
      if (res.status === 429) sawTooMany = true;
    }
    expect(sawTooMany).toBe(true);
  });

  it('logs out', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    const dash = await agent.get('/').expect(200);
    await agent.post('/logout').type('form').send({ _csrf: extractCsrf(dash.text) }).expect(302);
    const res = await agent.get('/').expect(302);
    expect(res.headers.location).toBe('/login');
  });
});
