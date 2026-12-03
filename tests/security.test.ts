import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { buildTestApp, completeSetup, extractCsrf, extractRecoveryCodes } from './helpers.js';

describe('security page and sensitive actions', () => {
  it('requires authentication', async () => {
    const { app } = buildTestApp();
    await completeSetup(app);
    const res = await request(app).get('/security').expect(302);
    expect(res.headers.location).toBe('/login');
  });

  it('regenerates recovery codes (recent auth satisfied right after setup)', async () => {
    const { app } = buildTestApp();
    const { agent, recoveryCodes } = await completeSetup(app);

    const page = await agent.get('/security').expect(200);
    await agent
      .post('/security/recovery/regenerate')
      .type('form')
      .send({ _csrf: extractCsrf(page.text) })
      .expect(302);

    const codesPage = await agent.get('/recovery-codes').expect(200);
    const fresh = extractRecoveryCodes(codesPage.text);
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toEqual(recoveryCodes);
  });

  it('changes password only with the correct current password', async () => {
    const { app } = buildTestApp();
    const { agent, password } = await completeSetup(app);
    const page = await agent.get('/security').expect(200);
    const csrf = extractCsrf(page.text);

    const bad = await agent
      .post('/security/password')
      .type('form')
      .send({ _csrf: csrf, current_password: 'wrong-password', new_password: 'a-new-long-password', new_password_confirm: 'a-new-long-password' })
      .expect(302);
    expect(bad.headers.location).toContain('password_error');

    const good = await agent
      .post('/security/password')
      .type('form')
      .send({ _csrf: csrf, current_password: password, new_password: 'a-new-long-password', new_password_confirm: 'a-new-long-password' })
      .expect(302);
    expect(good.headers.location).toContain('notice=Password');
  });

  it('rejects mutating requests without a CSRF token', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    await agent.post('/security/recovery/regenerate').type('form').send({}).expect(403);
  });

  it('shows security events on the page', async () => {
    const { app } = buildTestApp();
    const { agent } = await completeSetup(app);
    const page = await agent.get('/security').expect(200);
    expect(page.text).toContain('setup_completed');
  });
});

describe('TOTP re-enrollment', () => {
  it('replaces the authenticator only after the new code verifies; old secret works until then', async () => {
    const { app } = buildTestApp();
    const { agent, totpSecret: oldSecret, username, password } = await completeSetup(app);
    const { generateSync } = await import('otplib');
    const { extractTotpSecret } = await import('./helpers.js');
    const request = (await import('supertest')).default;

    // Start re-enrollment (recent auth satisfied right after setup).
    const page = await agent.get('/security/totp').expect(200);
    const newSecret = extractTotpSecret(page.text);
    expect(newSecret).not.toBe(oldSecret);

    // Wrong code: nothing changes, old secret still logs in.
    await agent
      .post('/security/totp')
      .type('form')
      .send({ _csrf: extractCsrf(page.text), code: '000000' })
      .expect(400);

    const probeOld = request.agent(app);
    let login = await probeOld.get('/login').expect(200);
    await probeOld.post('/login').type('form').send({ _csrf: extractCsrf(login.text), username, password }).expect(302);
    let totpPage = await probeOld.get('/login/totp').expect(200);
    await probeOld
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: generateSync({ secret: oldSecret }) })
      .expect(302);

    // Correct code from the NEW secret: swap happens.
    const page2 = await agent.get('/security/totp').expect(200);
    await agent
      .post('/security/totp')
      .type('form')
      .send({ _csrf: extractCsrf(page2.text), code: generateSync({ secret: extractTotpSecret(page2.text) }) })
      .expect(302);

    // Old secret no longer logs in; new one does.
    const probeStale = request.agent(app);
    login = await probeStale.get('/login').expect(200);
    await probeStale.post('/login').type('form').send({ _csrf: extractCsrf(login.text), username, password }).expect(302);
    totpPage = await probeStale.get('/login/totp').expect(200);
    await probeStale
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: generateSync({ secret: oldSecret }) })
      .expect(401);

    const probeNew = request.agent(app);
    login = await probeNew.get('/login').expect(200);
    await probeNew.post('/login').type('form').send({ _csrf: extractCsrf(login.text), username, password }).expect(302);
    totpPage = await probeNew.get('/login/totp').expect(200);
    await probeNew
      .post('/login/totp')
      .type('form')
      .send({ _csrf: extractCsrf(totpPage.text), code: generateSync({ secret: extractTotpSecret(page2.text) }) })
      .expect(302);
  });
});

describe('health', () => {
  it('reports ok with db status and no environment details', async () => {
    const { app } = buildTestApp();
    const res = await request(app).get('/health').expect(200);
    expect(res.body).toEqual({ status: 'ok', db: true, version: expect.any(String) });
  });
});
