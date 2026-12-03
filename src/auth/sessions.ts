import session, { Store, type SessionData } from 'express-session';
import { eq, lt } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { sessions } from '../db/schema.js';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h absolute
const INACTIVITY_TTL_MS = 60 * 60 * 1000; // rolling 1h

class SqliteSessionStore extends Store {
  constructor(private db: Db) {
    super();
  }

  override get(sid: string, cb: (err?: unknown, session?: SessionData | null) => void): void {
    try {
      const row = this.db.select().from(sessions).where(eq(sessions.sid, sid)).get();
      if (!row || row.expiresAt.getTime() < Date.now()) return cb(undefined, null);
      cb(undefined, JSON.parse(row.data) as SessionData);
    } catch (err) {
      cb(err);
    }
  }

  override set(sid: string, data: SessionData, cb?: (err?: unknown) => void): void {
    try {
      const expires = data.cookie?.expires
        ? new Date(data.cookie.expires)
        : new Date(Date.now() + SESSION_TTL_MS);
      this.db
        .insert(sessions)
        .values({ sid, data: JSON.stringify(data), expiresAt: expires })
        .onConflictDoUpdate({
          target: sessions.sid,
          set: { data: JSON.stringify(data), expiresAt: expires },
        })
        .run();
      cb?.();
    } catch (err) {
      cb?.(err);
    }
  }

  override destroy(sid: string, cb?: (err?: unknown) => void): void {
    try {
      this.db.delete(sessions).where(eq(sessions.sid, sid)).run();
      cb?.();
    } catch (err) {
      cb?.(err);
    }
  }

  override touch(sid: string, data: SessionData, cb?: (err?: unknown) => void): void {
    this.set(sid, data, cb);
  }

  pruneExpired(): void {
    this.db.delete(sessions).where(lt(sessions.expiresAt, new Date())).run();
  }
}

export function createSessionMiddleware(db: Db, secret: string, secureCookies: boolean) {
  const store = new SqliteSessionStore(db);
  // Opportunistic pruning keeps the table tidy without a scheduler.
  setInterval(() => store.pruneExpired(), 15 * 60 * 1000).unref();
  return session({
    store,
    secret,
    name: 'mamcp.sid',
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: secureCookies,
      maxAge: INACTIVITY_TTL_MS,
    },
  });
}

declare module 'express-session' {
  interface SessionData {
    userId?: number;
    // Set after password success, before TOTP verification.
    pendingUserId?: number;
    // Last full (password+TOTP) authentication, epoch ms. Sensitive actions
    // require this to be recent.
    lastAuthAt?: number;
    // TOTP secret (encrypted) staged during setup enrollment, before it is
    // confirmed and persisted to the user row.
    setupTotpSecretEnc?: string;
    csrfToken?: string;
  }
}
