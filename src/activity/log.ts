import { desc, lt, eq, and, type SQL } from 'drizzle-orm';
import type { Db } from '../db/index.js';
import { activityLogs } from '../db/schema.js';

const RETENTION_DAYS = 90;

// Activity records are content-free by construction: the shape
// admits identifiers, counts, and categories only — no subjects, bodies,
// addresses, queries, or tokens.
export interface ActivityRecord {
  clientId: number | null;
  connectionId: number | null;
  accountAlias: string | null;
  action: string;
  status: 'success' | 'error' | 'denied';
  resultCount?: number | undefined;
  durationMs?: number | undefined;
  errorCategory?: string | undefined;
  ip?: string | undefined;
}

export function recordActivity(db: Db, rec: ActivityRecord): void {
  db.insert(activityLogs)
    .values({
      clientId: rec.clientId,
      connectionId: rec.connectionId,
      accountAlias: rec.accountAlias,
      action: rec.action,
      status: rec.status,
      resultCount: rec.resultCount ?? null,
      durationMs: rec.durationMs ?? null,
      errorCategory: rec.errorCategory ?? null,
      ip: rec.ip ?? null,
      createdAt: new Date(),
    })
    .run();
}

export function purgeOldActivity(db: Db, retentionDays = RETENTION_DAYS): number {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  const result = db.delete(activityLogs).where(lt(activityLogs.createdAt, cutoff)).run();
  return result.changes;
}

export interface ActivityFilter {
  clientId?: number | undefined;
  accountAlias?: string | undefined;
  action?: string | undefined;
  status?: string | undefined;
  limit?: number | undefined;
}

export function listActivity(db: Db, filter: ActivityFilter = {}) {
  const conditions: SQL[] = [];
  if (filter.clientId !== undefined) conditions.push(eq(activityLogs.clientId, filter.clientId));
  if (filter.accountAlias) conditions.push(eq(activityLogs.accountAlias, filter.accountAlias));
  if (filter.action) conditions.push(eq(activityLogs.action, filter.action));
  if (filter.status) conditions.push(eq(activityLogs.status, filter.status));
  const base = db.select().from(activityLogs);
  const query = conditions.length ? base.where(and(...conditions)) : base;
  return query.orderBy(desc(activityLogs.createdAt)).limit(filter.limit ?? 200).all();
}

// In-process daily purge — no external scheduler required.
export function startActivityPurgeSchedule(db: Db): void {
  purgeOldActivity(db);
  setInterval(() => purgeOldActivity(db), 24 * 60 * 60 * 1000).unref();
}
