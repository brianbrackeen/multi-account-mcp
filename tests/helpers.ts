import crypto from 'node:crypto';
import type http from 'node:http';
import type { Express } from 'express';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openTestDb, type Db } from '../src/db/index.js';

// supertest binds its ephemeral server with listen(0) — all interfaces — and
// then connects to 127.0.0.1:<port>. When another local process already holds
// that port on 127.0.0.1 specifically, the request lands in that process
// (spurious 404s / "socket hang up"). Bind explicitly to 127.0.0.1 instead,
// so the connect address is always ours. That bind is asynchronous, so the
// real port is filled into the URL just before the request is sent.
interface PendingServer extends http.Server {
  mrListening?: Promise<void>;
  mrPending?: boolean;
}
interface PatchedTest {
  url: string;
  _server?: http.Server;
  mrApp?: PendingServer;
  mrPath?: string;
}
const TestProto = (request as unknown as { Test: { prototype: Record<string, unknown> } }).Test.prototype;
const originalEnd = TestProto.end as (this: PatchedTest, fn?: unknown) => unknown;
TestProto.serverAddress = function (this: PatchedTest, app: PendingServer, path: string): string {
  // supertest closes the server after each request (agents reuse it), so
  // re-listen whenever it is neither bound nor already binding.
  if (!app.address() && !app.mrPending) {
    app.mrPending = true;
    app.mrListening = new Promise<void>((resolve) =>
      app.once('listening', () => {
        app.mrPending = false;
        resolve();
      }),
    );
    this._server = app.listen(0, '127.0.0.1');
  }
  this.mrApp = app;
  this.mrPath = path;
  return `http://127.0.0.1${path}`; // placeholder; hostname/path only (cookie jar)
};
TestProto.end = function (this: PatchedTest, fn?: unknown) {
  const app = this.mrApp;
  if (!app) return originalEnd.call(this, fn);
  void (app.mrListening ?? Promise.resolve()).then(() => {
    const addr = app.address();
    if (addr && typeof addr === 'object') this.url = `http://127.0.0.1:${addr.port}${this.mrPath ?? ''}`;
    originalEnd.call(this, fn);
  });
  return this;
};

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    APP_URL: 'http://localhost:8080',
    PORT: '8080',
    DATA_DIR: './data-test',
    ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
    SESSION_SECRET: crypto.randomBytes(32).toString('base64'),
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    ...overrides,
  } as NodeJS.ProcessEnv);
}

const unexpectedFetch: typeof fetch = () => {
  throw new Error('Unexpected network call in test — pass a fetchFn stub');
};

export function buildTestApp(
  fetchFn: typeof fetch = unexpectedFetch,
  env: Record<string, string> = {},
): {
  app: Express;
  db: Db;
  config: Config;
} {
  const config = testConfig(env);
  const db = openTestDb();
  const app = createApp({ config, db, log: createLogger('silent' as never), fetchFn });
  return { app, db, config };
}

export function extractCsrf(html: string): string {
  const m = html.match(/name="_csrf" value="([^"]+)"/);
  if (!m) throw new Error('No CSRF token found in page');
  return m[1]!;
}

export function extractTotpSecret(html: string): string {
  // The <code> element may carry attributes (e.g. class="copyable").
  const m = html.match(/<code[^>]*>([A-Z2-7]{16,})<\/code>/);
  if (!m) throw new Error('No TOTP secret found in page');
  return m[1]!;
}

export function extractRecoveryCodes(html: string): string[] {
  return [...html.matchAll(/<code>([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})<\/code>/g)].map(
    (m) => m[1]!,
  );
}

export interface SetupResult {
  agent: ReturnType<typeof request.agent>;
  recoveryCodes: string[];
  totpSecret: string;
  username: string;
  password: string;
}

// Drives the whole setup wizard and returns an authenticated agent.
export async function completeSetup(app: Express): Promise<SetupResult> {
  const { generateSync } = await import('otplib');
  const agent = request.agent(app);
  const username = 'owner';
  const password = 'correct-horse-battery';

  const setupPage = await agent.get('/setup').expect(200);
  let csrf = extractCsrf(setupPage.text);

  await agent
    .post('/setup/account')
    .type('form')
    .send({ _csrf: csrf, username, email: 'owner@example.com', password, password_confirm: password })
    .expect(302);

  const totpPage = await agent.get('/setup/totp').expect(200);
  csrf = extractCsrf(totpPage.text);
  const totpSecret = extractTotpSecret(totpPage.text);

  await agent
    .post('/setup/totp')
    .type('form')
    .send({ _csrf: csrf, code: generateSync({ secret: totpSecret }) })
    .expect(302);

  const codesPage = await agent.get('/recovery-codes').expect(200);
  const recoveryCodes = extractRecoveryCodes(codesPage.text);
  csrf = extractCsrf(codesPage.text);
  await agent.post('/recovery-codes/ack').type('form').send({ _csrf: csrf }).expect(302);

  return { agent, recoveryCodes, totpSecret, username, password };
}
