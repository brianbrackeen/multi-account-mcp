import type { BusyInterval, CalendarEventInput, ProviderEvent } from '../providers/types.js';
import { calendarProviderFor } from '../providers/registry.js';
import { eventRef } from '../providers/refs.js';
import { markSuccess } from '../providers/tokens.js';
import { recordActivity } from '../activity/log.js';
import { clientHasPermission, clientMayUseConnection, type McpClient } from '../mcp/clients.js';
import type { Permission } from '../mcp/permissions.js';
import { activeConnections, getConnectionByAlias, type ConnectionRow } from '../connections/service.js';
import { MailServiceError, categorize, type MailCtx } from '../mail/service.js';

const MAX_EVENTS = 100;

interface CallMeta {
  client: McpClient;
  ip?: string | undefined;
}

function requirePermission(meta: CallMeta, permission: Permission): void {
  if (!clientHasPermission(meta.client, permission)) {
    throw new MailServiceError(`This MCP client does not have the "${permission}" permission`, 'denied');
  }
}

function hasCalendarService(conn: ConnectionRow): boolean {
  return (JSON.parse(conn.services) as string[]).includes('calendar');
}

// Calendar write access is derived from granted OAuth scopes at call time.
export function calendarCanWrite(conn: ConnectionRow): boolean {
  const s = conn.grantedScopes;
  return s.includes('https://www.googleapis.com/auth/calendar.events') || s.includes('Calendars.ReadWrite');
}

function allowedCalendarConnections(ctx: MailCtx, meta: CallMeta): ConnectionRow[] {
  return activeConnections(ctx.db).filter((c) => clientMayUseConnection(meta.client, c.id) && hasCalendarService(c));
}

function resolveCalendarConnection(ctx: MailCtx, meta: CallMeta, alias: string): ConnectionRow {
  const conn = getConnectionByAlias(ctx.db, alias);
  if (!conn || !clientMayUseConnection(meta.client, conn.id) || conn.status === 'disconnected') {
    throw new MailServiceError(`No connected account with alias "${alias}"`, 'not_found');
  }
  if (!hasCalendarService(conn)) {
    throw new MailServiceError(`Account "${alias}" has no calendar access — reconnect it with calendar enabled`, 'invalid');
  }
  return conn;
}

function log(
  ctx: MailCtx,
  meta: CallMeta,
  action: string,
  conn: ConnectionRow | null,
  started: number,
  status: 'success' | 'error' | 'denied',
  extra?: { resultCount?: number; errorCategory?: string },
): void {
  recordActivity(ctx.db, {
    clientId: meta.client.id,
    connectionId: conn?.id ?? null,
    accountAlias: conn?.alias ?? null,
    action,
    status,
    resultCount: extra?.resultCount,
    durationMs: Date.now() - started,
    errorCategory: extra?.errorCategory,
    ip: meta.ip,
  });
}

export interface CalendarEventOut extends Omit<ProviderEvent, 'eventId'> {
  eventRef: string;
  accountAlias: string;
  provider: string;
}

export interface SearchEventsInput {
  account: string; // alias or 'all'
  fromDate: string; // ISO datetime
  toDate: string;
  query?: string | undefined;
  limit?: number | undefined;
}

export async function searchEvents(ctx: MailCtx, meta: CallMeta, input: SearchEventsInput): Promise<CalendarEventOut[]> {
  requirePermission(meta, 'calendar.read');
  const started = Date.now();
  const limit = Math.min(Math.max(input.limit ?? 50, 1), MAX_EVENTS);
  const targets =
    input.account === 'all' ? allowedCalendarConnections(ctx, meta) : [resolveCalendarConnection(ctx, meta, input.account)];

  const perAccount = await Promise.all(
    targets.map(async (conn) => {
      try {
        const provider = calendarProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
        const events = await provider.listEvents({ fromDate: input.fromDate, toDate: input.toDate, query: input.query, limit });
        markSuccess(ctx.db, conn.id);
        log(ctx, meta, 'calendar.search', conn, started, 'success', { resultCount: events.length });
        return events.map((e) => sealEvent(ctx, conn, e));
      } catch (err) {
        log(ctx, meta, 'calendar.search', conn, started, 'error', { errorCategory: categorize(err) });
        if (input.account === 'all') return [];
        throw err;
      }
    }),
  );

  return perAccount
    .flat()
    .sort((a, b) => (a.start < b.start ? -1 : 1))
    .slice(0, limit);
}

export interface CreateEventInput extends CalendarEventInput {
  account: string; // explicit alias — creating events always names the calendar
}

export async function createEvent(
  ctx: MailCtx,
  meta: CallMeta,
  input: CreateEventInput,
): Promise<{ eventRef: string; accountAlias: string }> {
  requirePermission(meta, 'calendar.write');
  const started = Date.now();
  const conn = resolveCalendarConnection(ctx, meta, input.account);
  if (!calendarCanWrite(conn)) {
    throw new MailServiceError(
      `Account "${conn.alias}" has read-only calendar access — reconnect it with "create/manage events" enabled`,
      'denied',
    );
  }
  if (!input.title.trim()) throw new MailServiceError('Event title is required', 'invalid');
  if (!input.start || !input.end) throw new MailServiceError('Event start and end are required', 'invalid');
  try {
    const provider = calendarProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    const created = await provider.createEvent(input);
    markSuccess(ctx.db, conn.id);
    log(ctx, meta, 'calendar.create', conn, started, 'success');
    return { eventRef: eventRef.seal(conn.id, created.eventId, ctx.key), accountAlias: conn.alias };
  } catch (err) {
    log(ctx, meta, 'calendar.create', conn, started, 'error', { errorCategory: categorize(err) });
    throw err;
  }
}

// ---- unified free/busy ----

export function mergeBusy(intervals: BusyInterval[]): BusyInterval[] {
  const sorted = [...intervals]
    .filter((i) => i.start && i.end && i.start < i.end)
    .sort((a, b) => (a.start < b.start ? -1 : 1));
  const merged: BusyInterval[] = [];
  for (const cur of sorted) {
    const last = merged[merged.length - 1];
    if (last && cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

export function freeSlots(
  busy: BusyInterval[],
  windowStart: string,
  windowEnd: string,
  durationMinutes: number,
  maxSlots = 20,
): BusyInterval[] {
  const durMs = durationMinutes * 60_000;
  const slots: BusyInterval[] = [];
  let cursor = new Date(windowStart).getTime();
  const end = new Date(windowEnd).getTime();
  const blocks = mergeBusy(busy).map((b) => ({ start: new Date(b.start).getTime(), end: new Date(b.end).getTime() }));

  for (const block of blocks) {
    if (block.start - cursor >= durMs) slots.push({ start: iso(cursor), end: iso(block.start) });
    cursor = Math.max(cursor, block.end);
    if (slots.length >= maxSlots || cursor >= end) break;
  }
  if (slots.length < maxSlots && end - cursor >= durMs) slots.push({ start: iso(cursor), end: iso(end) });
  return slots.slice(0, maxSlots);

  function iso(ms: number): string {
    return new Date(ms).toISOString();
  }
}

export interface FreeTimeResult {
  window: { start: string; end: string };
  duration_minutes: number;
  accounts_checked: string[];
  accounts_failed: string[];
  busy: BusyInterval[];
  free_slots: BusyInterval[];
}

export async function findFreeTime(
  ctx: MailCtx,
  meta: CallMeta,
  input: { account: string; fromDate: string; toDate: string; durationMinutes: number },
): Promise<FreeTimeResult> {
  requirePermission(meta, 'calendar.read');
  const started = Date.now();
  const targets =
    input.account === 'all' ? allowedCalendarConnections(ctx, meta) : [resolveCalendarConnection(ctx, meta, input.account)];
  if (targets.length === 0) {
    throw new MailServiceError('No calendar-enabled accounts are available to this client', 'not_found');
  }

  const checked: string[] = [];
  const failed: string[] = [];
  const all: BusyInterval[] = [];
  await Promise.all(
    targets.map(async (conn) => {
      try {
        const provider = calendarProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
        const busy = await provider.freeBusy(input.fromDate, input.toDate);
        markSuccess(ctx.db, conn.id);
        all.push(...busy);
        checked.push(conn.alias);
        log(ctx, meta, 'calendar.freebusy', conn, started, 'success', { resultCount: busy.length });
      } catch (err) {
        failed.push(conn.alias);
        log(ctx, meta, 'calendar.freebusy', conn, started, 'error', { errorCategory: categorize(err) });
      }
    }),
  );

  const busy = mergeBusy(all);
  return {
    window: { start: input.fromDate, end: input.toDate },
    duration_minutes: input.durationMinutes,
    accounts_checked: checked.sort(),
    accounts_failed: failed.sort(),
    busy,
    free_slots: freeSlots(busy, input.fromDate, input.toDate, input.durationMinutes),
  };
}

function sealEvent(ctx: MailCtx, conn: ConnectionRow, e: ProviderEvent): CalendarEventOut {
  const { eventId, ...rest } = e;
  return { ...rest, eventRef: eventRef.seal(conn.id, eventId, ctx.key), accountAlias: conn.alias, provider: conn.provider };
}
