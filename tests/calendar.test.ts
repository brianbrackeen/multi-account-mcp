import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb } from '../src/db/index.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { createMcpClient, toClient, type McpClient } from '../src/mcp/clients.js';
import { GoogleCalendarProvider } from '../src/providers/google/calendar.js';
import { MicrosoftCalendarProvider } from '../src/providers/microsoft/graph-calendar.js';
import * as cal from '../src/calendar/service.js';
import type { MailCtx } from '../src/mail/service.js';
import type { Permission } from '../src/mcp/permissions.js';

const key = crypto.randomBytes(32);
const token = async () => 't';

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status });
}

describe('mergeBusy / freeSlots', () => {
  it('merges overlapping and adjacent intervals', () => {
    const merged = cal.mergeBusy([
      { start: '2026-08-24T10:00:00Z', end: '2026-08-24T11:00:00Z' },
      { start: '2026-08-24T10:30:00Z', end: '2026-08-24T12:00:00Z' },
      { start: '2026-08-24T14:00:00Z', end: '2026-08-24T15:00:00Z' },
      { start: '2026-08-24T12:00:00Z', end: '2026-08-24T12:30:00Z' },
    ]);
    expect(merged).toEqual([
      { start: '2026-08-24T10:00:00Z', end: '2026-08-24T12:30:00Z' },
      { start: '2026-08-24T14:00:00Z', end: '2026-08-24T15:00:00Z' },
    ]);
  });

  it('computes free slots of at least the requested duration', () => {
    const slots = cal.freeSlots(
      [
        { start: '2026-08-24T10:00:00Z', end: '2026-08-24T11:00:00Z' },
        { start: '2026-08-24T13:00:00Z', end: '2026-08-24T13:30:00Z' },
      ],
      '2026-08-24T09:00:00Z',
      '2026-08-24T17:00:00Z',
      60,
    );
    expect(slots).toEqual([
      { start: '2026-08-24T09:00:00.000Z', end: '2026-08-24T10:00:00.000Z' },
      { start: '2026-08-24T11:00:00.000Z', end: '2026-08-24T13:00:00.000Z' },
      { start: '2026-08-24T13:30:00.000Z', end: '2026-08-24T17:00:00.000Z' },
    ]);
  });

  it('skips gaps shorter than the duration and handles a fully free window', () => {
    const tight = cal.freeSlots(
      [{ start: '2026-08-24T09:30:00Z', end: '2026-08-24T16:45:00Z' }],
      '2026-08-24T09:00:00Z',
      '2026-08-24T17:00:00Z',
      60,
    );
    expect(tight).toEqual([]);
    const empty = cal.freeSlots([], '2026-08-24T09:00:00Z', '2026-08-24T17:00:00Z', 60);
    expect(empty).toHaveLength(1);
  });
});

describe('GoogleCalendarProvider', () => {
  const GOOGLE_EVENT = {
    id: 'ev1',
    summary: 'Standup',
    status: 'confirmed',
    location: 'Meet',
    start: { dateTime: '2026-08-24T15:00:00Z' },
    end: { dateTime: '2026-08-24T15:30:00Z' },
    organizer: { email: 'boss@x.co' },
    attendees: [{ email: 'me@x.co', displayName: 'Me', responseStatus: 'accepted' }],
  };

  it('lists and normalizes events', async () => {
    const fetchFn: typeof fetch = async (input) =>
      String(input).includes('/events?') ? json({ items: [GOOGLE_EVENT] }) : json({}, 404);
    const events = await new GoogleCalendarProvider(fetchFn, token).listEvents({
      fromDate: '2026-08-24T00:00:00Z',
      toDate: '2026-08-25T00:00:00Z',
      limit: 10,
    });
    expect(events[0]).toMatchObject({ eventId: 'ev1', title: 'Standup', allDay: false, organizer: 'boss@x.co' });
    expect(events[0]!.attendees[0]).toEqual({ address: 'me@x.co', name: 'Me', response: 'accepted' });
  });

  it('creates timed and all-day events with the right shapes', async () => {
    const bodies: unknown[] = [];
    const fetchFn: typeof fetch = async (input, init) => {
      if (init?.method === 'POST') bodies.push(JSON.parse(String(init.body)));
      return json({ id: 'new-ev' });
    };
    const p = new GoogleCalendarProvider(fetchFn, token);
    await p.createEvent({ title: 'Call', start: '2026-08-24T15:00:00Z', end: '2026-08-24T16:00:00Z', attendees: ['a@b.co'] });
    await p.createEvent({ title: 'Trip', start: '2026-08-25', end: '2026-08-27', allDay: true });
    expect(bodies[0]).toMatchObject({
      summary: 'Call',
      start: { dateTime: '2026-08-24T15:00:00Z' },
      attendees: [{ email: 'a@b.co' }],
    });
    expect(bodies[1]).toMatchObject({ start: { date: '2026-08-25' }, end: { date: '2026-08-27' } });
  });

  it('reads free/busy from the freeBusy endpoint', async () => {
    const fetchFn: typeof fetch = async (input) =>
      String(input).includes('/freeBusy')
        ? json({ calendars: { primary: { busy: [{ start: '2026-08-24T10:00:00Z', end: '2026-08-24T11:00:00Z' }] } } })
        : json({}, 404);
    const busy = await new GoogleCalendarProvider(fetchFn, token).freeBusy('2026-08-24T00:00:00Z', '2026-08-25T00:00:00Z');
    expect(busy).toHaveLength(1);
  });
});

describe('MicrosoftCalendarProvider', () => {
  const GRAPH_EVENT = {
    id: 'gev1',
    subject: 'Review',
    isAllDay: false,
    showAs: 'busy',
    location: { displayName: 'Teams' },
    start: { dateTime: '2026-08-24T15:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-08-24T16:00:00.0000000', timeZone: 'UTC' },
    organizer: { emailAddress: { address: 'boss@corp.com' } },
    attendees: [{ emailAddress: { address: 'me@corp.com', name: 'Me' }, status: { response: 'accepted' } }],
  };

  it('lists calendarView events normalized to UTC ISO', async () => {
    const fetchFn: typeof fetch = async (input) =>
      String(input).includes('/calendarView?') ? json({ value: [GRAPH_EVENT] }) : json({}, 404);
    const events = await new MicrosoftCalendarProvider(fetchFn, token).listEvents({
      fromDate: '2026-08-24T00:00:00Z',
      toDate: '2026-08-25T00:00:00Z',
      limit: 10,
    });
    expect(events[0]).toMatchObject({ eventId: 'gev1', title: 'Review', start: '2026-08-24T15:00:00Z', status: 'busy' });
  });

  it('derives busy intervals from non-free events', async () => {
    const fetchFn: typeof fetch = async (input) =>
      String(input).includes('/calendarView?')
        ? json({ value: [GRAPH_EVENT, { ...GRAPH_EVENT, id: 'gev2', showAs: 'free' }] })
        : json({}, 404);
    const busy = await new MicrosoftCalendarProvider(fetchFn, token).freeBusy('2026-08-24T00:00:00Z', '2026-08-25T00:00:00Z');
    expect(busy).toEqual([{ start: '2026-08-24T15:00:00Z', end: '2026-08-24T16:00:00Z' }]);
  });
});

// ---- service-level tests ----

const CAL_SCOPES = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly';

function fixture(opts?: { permissions?: Permission[]; scopes?: string }) {
  const db = openTestDb();
  const scopes = opts?.scopes ?? CAL_SCOPES;
  const a = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-a',
    email: 'a@x.co',
    accessToken: 'token-a',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: scopes,
  }).connection;
  renameAlias(db, a.id, 'personal');
  const b = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-b',
    email: 'b@x.co',
    accessToken: 'token-b',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: scopes,
  }).connection;
  renameAlias(db, b.id, 'work');

  const { client: row } = createMcpClient(db, {
    name: 'cal-client',
    permissions: opts?.permissions ?? ['calendar.read', 'calendar.write'],
    allowedConnectionIds: null,
  });
  const client: McpClient = toClient(row);

  // Busy times differ per account (selected by bearer token).
  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const auth = String((init?.headers as Record<string, string>)?.authorization ?? '');
    if (url.includes('/freeBusy')) {
      const busy =
        auth === 'Bearer token-a'
          ? [{ start: '2026-08-24T10:00:00Z', end: '2026-08-24T11:00:00Z' }]
          : [{ start: '2026-08-24T10:30:00Z', end: '2026-08-24T12:00:00Z' }];
      return json({ calendars: { primary: { busy } } });
    }
    if (url.includes('/events?')) {
      return json({
        items: [
          {
            id: `ev-${auth.slice(-1)}`,
            summary: 'Meeting',
            start: { dateTime: '2026-08-24T15:00:00Z' },
            end: { dateTime: '2026-08-24T15:30:00Z' },
          },
        ],
      });
    }
    if (url.endsWith('/calendars/primary/events') && init?.method === 'POST') return json({ id: 'created-1' });
    return json({}, 404);
  };

  const ctx: MailCtx = { db, key, fetchFn };
  return { db, ctx, client };
}

describe('calendar service', () => {
  it('searches events across all accounts with sealed refs', async () => {
    const f = fixture();
    const events = await cal.searchEvents(f.ctx, { client: f.client }, {
      account: 'all',
      fromDate: '2026-08-24T00:00:00Z',
      toDate: '2026-08-25T00:00:00Z',
    });
    expect(events).toHaveLength(2);
    expect(events[0]!.eventRef.startsWith('evt_')).toBe(true);
    expect(events.map((e) => e.accountAlias).sort()).toEqual(['personal', 'work']);
  });

  it('denies without calendar.read', async () => {
    const f = fixture({ permissions: ['mail.read'] });
    await expect(
      cal.searchEvents(f.ctx, { client: f.client }, { account: 'all', fromDate: '2026-08-24T00:00:00Z', toDate: '2026-08-25T00:00:00Z' }),
    ).rejects.toMatchObject({ code: 'denied' });
  });

  it('creates an event on the named account only, gated by write scope', async () => {
    const f = fixture();
    const created = await cal.createEvent(f.ctx, { client: f.client }, {
      account: 'work',
      title: 'Demo',
      start: '2026-08-24T15:00:00Z',
      end: '2026-08-24T16:00:00Z',
    });
    expect(created.accountAlias).toBe('work');

    const readOnly = fixture({ scopes: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly' });
    await expect(
      cal.createEvent(readOnly.ctx, { client: readOnly.client }, {
        account: 'personal',
        title: 'Demo',
        start: '2026-08-24T15:00:00Z',
        end: '2026-08-24T16:00:00Z',
      }),
    ).rejects.toMatchObject({ code: 'denied' });
  });

  it('findFreeTime merges busy across accounts and returns slots', async () => {
    const f = fixture();
    const result = await cal.findFreeTime(f.ctx, { client: f.client }, {
      account: 'all',
      fromDate: '2026-08-24T09:00:00Z',
      toDate: '2026-08-24T13:00:00Z',
      durationMinutes: 30,
    });
    expect(result.accounts_checked).toEqual(['personal', 'work']);
    // 10:00–11:00 and 10:30–12:00 merge into 10:00–12:00.
    expect(result.busy).toEqual([{ start: '2026-08-24T10:00:00Z', end: '2026-08-24T12:00:00Z' }]);
    expect(result.free_slots).toEqual([
      { start: '2026-08-24T09:00:00.000Z', end: '2026-08-24T10:00:00.000Z' },
      { start: '2026-08-24T12:00:00.000Z', end: '2026-08-24T13:00:00.000Z' },
    ]);
  });

  it('accounts without calendar service are excluded', async () => {
    const f = fixture({ scopes: 'openid email https://www.googleapis.com/auth/gmail.readonly' });
    await expect(
      cal.findFreeTime(f.ctx, { client: f.client }, {
        account: 'all',
        fromDate: '2026-08-24T09:00:00Z',
        toDate: '2026-08-24T13:00:00Z',
        durationMinutes: 30,
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
