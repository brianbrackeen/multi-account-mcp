// Composed, read-only tools that lean into the product's core promise:
// one call that spans every account and every service. Pure composition of
// the mail/calendar/drive services — all permission, allowlist, and
// capability enforcement happens in those layers.
import type { McpClient } from '../mcp/clients.js';
import { clientHasPermission } from '../mcp/clients.js';
import type { MailCtx } from '../mail/service.js';
import * as mail from '../mail/service.js';
import * as calendar from '../calendar/service.js';
import * as drive from '../drive/service.js';
import { MailServiceError } from '../mail/service.js';

interface CallMeta {
  client: McpClient;
  ip?: string | undefined;
}

export interface SearchAllResult {
  query: string;
  searched: string[]; // domains actually searched
  skipped: { domain: string; reason: string }[];
  mail: Awaited<ReturnType<typeof mail.searchEmail>>;
  files: Awaited<ReturnType<typeof drive.searchFiles>>;
  events: Awaited<ReturnType<typeof calendar.searchEvents>>;
}

// Federated search: mail + documents (+ events in a ±90-day window) across
// every account this client may see. Domains the client lacks permission for
// are skipped and reported, never silently dropped.
export async function searchAll(
  ctx: MailCtx,
  meta: CallMeta,
  input: { query: string; limit?: number | undefined },
): Promise<SearchAllResult> {
  const query = input.query.trim();
  if (!query) throw new MailServiceError('A search query is required', 'invalid');
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 25);

  const searched: string[] = [];
  const skipped: { domain: string; reason: string }[] = [];

  const wants = (domain: string, permission: Parameters<typeof clientHasPermission>[1]): boolean => {
    if (clientHasPermission(meta.client, permission)) {
      searched.push(domain);
      return true;
    }
    skipped.push({ domain, reason: `missing ${permission} permission` });
    return false;
  };

  const now = Date.now();
  const window = 90 * 24 * 60 * 60 * 1000;

  const [mailResults, fileResults, eventResults] = await Promise.all([
    wants('mail', 'mail.search')
      ? mail.searchEmail(ctx, meta, { account: 'all', query, limit }).catch(() => [])
      : Promise.resolve([]),
    wants('files', 'drive.read')
      ? drive.searchFiles(ctx, meta, { account: 'all', query, limit }).catch(() => [])
      : Promise.resolve([]),
    wants('events', 'calendar.read')
      ? calendar
          .searchEvents(ctx, meta, {
            account: 'all',
            fromDate: new Date(now - window).toISOString(),
            toDate: new Date(now + window).toISOString(),
            query,
            limit,
          })
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  return { query, searched, skipped, mail: mailResults, files: fileResults, events: eventResults };
}

export interface DailyBriefResult {
  generated_for: { from: string; to: string };
  included: string[];
  skipped: { section: string; reason: string }[];
  unread_mail: Awaited<ReturnType<typeof mail.searchEmail>>;
  events: Awaited<ReturnType<typeof calendar.searchEvents>>;
}

// The morning brief: unread mail from the last day plus the day's events,
// across every account, in one call. `day_start`/`day_end` come from the AI
// client so the owner's timezone is respected without the server guessing.
export async function dailyBrief(
  ctx: MailCtx,
  meta: CallMeta,
  input: { dayStart: string; dayEnd: string; unreadLimit?: number | undefined },
): Promise<DailyBriefResult> {
  const start = new Date(input.dayStart);
  const end = new Date(input.dayEnd);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    throw new MailServiceError('day_start must be a valid ISO datetime before day_end', 'invalid');
  }

  const included: string[] = [];
  const skipped: { section: string; reason: string }[] = [];

  let unread: Awaited<ReturnType<typeof mail.searchEmail>> = [];
  if (clientHasPermission(meta.client, 'mail.search')) {
    included.push('unread_mail');
    const fromDate = start.toISOString().slice(0, 10);
    unread = await mail
      .searchEmail(ctx, meta, {
        account: 'all',
        unread: true,
        fromDate,
        limit: Math.min(Math.max(input.unreadLimit ?? 25, 1), 50),
      })
      .catch(() => []);
  } else {
    skipped.push({ section: 'unread_mail', reason: 'missing mail.search permission' });
  }

  let events: Awaited<ReturnType<typeof calendar.searchEvents>> = [];
  if (clientHasPermission(meta.client, 'calendar.read')) {
    included.push('events');
    events = await calendar
      .searchEvents(ctx, meta, { account: 'all', fromDate: start.toISOString(), toDate: end.toISOString(), limit: 50 })
      .catch(() => []);
  } else {
    skipped.push({ section: 'events', reason: 'missing calendar.read permission' });
  }

  return {
    generated_for: { from: start.toISOString(), to: end.toISOString() },
    included,
    skipped,
    unread_mail: unread,
    events,
  };
}
