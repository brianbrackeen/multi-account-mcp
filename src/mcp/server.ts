import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { APP_VERSION } from '../version.js';
import type { McpClient } from './clients.js';
import type { Permission } from './permissions.js';
import type { MailCtx } from '../mail/service.js';
import * as mail from '../mail/service.js';
import * as write from '../mail/write.js';
import * as calendar from '../calendar/service.js';
import * as drive from '../drive/service.js';
import * as composed from '../composed/service.js';
import { MailServiceError } from '../mail/service.js';
import { ProviderError } from '../providers/types.js';

interface ToolMeta {
  client: McpClient;
  ip?: string | undefined;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  const message =
    err instanceof MailServiceError || err instanceof ProviderError
      ? err.message
      : 'Internal error handling the request';
  return { isError: true, content: [{ type: 'text', text: message }] };
}

async function run(fn: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
}

// Builds a per-request MCP server bound to one authenticated client.
// Read tools never trigger write tools: each tool maps to exactly
// one service call and authorization lives server-side, never in email text.
// Permission(s) behind each tool (any one suffices for the composed tools,
// which skip sections they lack). Also advertised as the tool's OAuth scopes.
const TOOL_PERMISSIONS: Record<string, Permission[]> = {
  list_email_accounts: ['mail.accounts.read'],
  search_email: ['mail.search'],
  get_message: ['mail.read'],
  get_thread: ['mail.read'],
  create_draft: ['mail.draft'],
  create_reply_draft: ['mail.draft'],
  send_draft: ['mail.send'],
  send_email: ['mail.send'],
  mark_read: ['mail.modify'],
  mark_unread: ['mail.modify'],
  archive_message: ['mail.modify'],
  move_to_trash: ['mail.modify'],
  search_events: ['calendar.read'],
  create_event: ['calendar.write'],
  find_free_time: ['calendar.read'],
  search_files: ['drive.read'],
  get_document: ['drive.read'],
  search_all: ['mail.search', 'drive.read', 'calendar.read'],
  daily_brief: ['mail.search', 'calendar.read'],
};

const READ_ONLY_TOOLS = new Set([
  'list_email_accounts',
  'search_email',
  'get_message',
  'get_thread',
  'search_events',
  'find_free_time',
  'search_files',
  'get_document',
  'search_all',
  'daily_brief',
]);

export function buildMcpServer(ctx: MailCtx, meta: ToolMeta): McpServer {
  const mcp = new McpServer({ name: 'multi-account-mcp', version: APP_VERSION });
  // OAuth grants (ChatGPT) only see tools they are permitted to call, so the
  // app never offers write actions the owner didn't grant. Bearer clients keep
  // the full list. Either way, every call is re-checked in the service layer.
  const server = {
    registerTool: ((name: string, config: Record<string, unknown>, cb: unknown) => {
      const perms = TOOL_PERMISSIONS[name] ?? [];
      if (meta.client.authType === 'oauth' && !perms.some((p) => meta.client.permissions.includes(p))) return;
      return (mcp.registerTool as (n: string, c: unknown, f: unknown) => unknown)(
        name,
        {
          ...config,
          annotations: READ_ONLY_TOOLS.has(name) ? { readOnlyHint: true, openWorldHint: false } : { readOnlyHint: false },
          _meta: { securitySchemes: [{ type: 'oauth2', scopes: perms }] },
        },
        cb,
      );
    }) as McpServer['registerTool'],
  };

  server.registerTool(
    'list_email_accounts',
    {
      title: 'List connected accounts',
      description:
        'List the connected accounts available to this client: alias, provider, status, services (mail/calendar/drive), and authorized mail access levels. Use aliases to address accounts in other tools.',
      inputSchema: {},
    },
    () => run(() => mail.listAccounts(ctx, meta)),
  );

  server.registerTool(
    'search_email',
    {
      title: 'Search email',
      description:
        'Search one account (by alias) or all accounts (account="all"). Returns message summaries with opaque message_ref/thread_ref identifiers for use with get_message/get_thread.',
      inputSchema: {
        account: z.string().describe('Account alias, or "all" to search every account').default('all'),
        query: z.string().optional().describe('Search terms. Gmail accounts accept Gmail operators like from:, subject:'),
        from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Only messages on/after this date (YYYY-MM-DD)'),
        to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Only messages on/before this date (YYYY-MM-DD)'),
        unread: z.boolean().optional().describe('Only unread messages'),
        folder: z.string().optional().describe('Folder/label to search, e.g. "inbox", "sent"'),
        limit: z.number().int().min(1).max(mail.MAX_SEARCH_LIMIT).optional().describe('Max results (default 25, cap 100)'),
      },
    },
    (args) =>
      run(() =>
        mail.searchEmail(ctx, meta, {
          account: args.account,
          query: args.query,
          fromDate: args.from_date,
          toDate: args.to_date,
          unread: args.unread,
          folder: args.folder,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    'get_message',
    {
      title: 'Get a message',
      description: 'Fetch one full message (bodies and attachment metadata) by its opaque message_ref.',
      inputSchema: { message_ref: z.string().describe('Opaque message reference from search_email') },
    },
    (args) => run(() => mail.getMessage(ctx, meta, args.message_ref)),
  );

  server.registerTool(
    'get_thread',
    {
      title: 'Get a thread',
      description: 'Fetch a full conversation thread by its opaque thread_ref.',
      inputSchema: { thread_ref: z.string().describe('Opaque thread reference from search_email or get_message') },
    },
    (args) => run(() => mail.getThread(ctx, meta, args.thread_ref)),
  );

  const composeShape = {
    account: z.string().describe('Account alias to compose from (required — see list_email_accounts)'),
    to: z.array(z.string()).min(1).describe('Recipient email addresses'),
    cc: z.array(z.string()).optional().describe('CC email addresses'),
    subject: z.string().describe('Subject line'),
    body_text: z.string().describe('Plain-text body'),
  };

  server.registerTool(
    'create_draft',
    {
      title: 'Create a draft',
      description:
        'Create a NEW email draft in the given account (draft is stored provider-side; nothing is sent). For replies use create_reply_draft instead — it picks the correct account automatically.',
      inputSchema: composeShape,
    },
    (args) =>
      run(() =>
        write.createDraft(ctx, meta, {
          account: args.account,
          to: args.to,
          cc: args.cc,
          subject: args.subject,
          bodyText: args.body_text,
        }),
      ),
  );

  server.registerTool(
    'create_reply_draft',
    {
      title: 'Create a reply draft',
      description:
        'Create a reply draft to an existing message. The reply is ALWAYS created in the mailbox that received the original message — there is no account parameter and the server rejects any attempt to reply from a different identity.',
      inputSchema: {
        message_ref: z.string().describe('Opaque message reference of the message being replied to'),
        body_text: z.string().describe('Plain-text reply body'),
        reply_all: z.boolean().optional().describe('Reply to all recipients (default false)'),
      },
    },
    (args) =>
      run(() => write.createReplyDraft(ctx, meta, { messageRef: args.message_ref, bodyText: args.body_text, replyAll: args.reply_all })),
  );

  server.registerTool(
    'send_draft',
    {
      title: 'Send a draft',
      description: 'Send a previously created draft by its draft_ref. Requires the mail.send permission.',
      inputSchema: { draft_ref: z.string().describe('Opaque draft reference from create_draft/create_reply_draft') },
    },
    (args) => run(() => write.sendDraft(ctx, meta, args.draft_ref)),
  );

  server.registerTool(
    'send_email',
    {
      title: 'Send an email',
      description: 'Compose and immediately send a NEW email from the given account. Requires the mail.send permission. Prefer drafting first when the user wants review.',
      inputSchema: composeShape,
    },
    (args) =>
      run(() =>
        write.sendEmail(ctx, meta, {
          account: args.account,
          to: args.to,
          cc: args.cc,
          subject: args.subject,
          bodyText: args.body_text,
        }),
      ),
  );

  const refShape = { message_ref: z.string().describe('Opaque message reference') };
  const modifyTools = [
    ['mark_read', 'Mark a message as read'],
    ['mark_unread', 'Mark a message as unread'],
    ['archive_message', 'Archive a message (remove from inbox)'],
    ['move_to_trash', 'Move a message to trash'],
  ] as const;
  const opFor = { mark_read: 'mark_read', mark_unread: 'mark_unread', archive_message: 'archive', move_to_trash: 'trash' } as const;

  for (const [name, description] of modifyTools) {
    server.registerTool(
      name,
      { title: description, description: `${description}. Requires the mail.modify permission.`, inputSchema: refShape },
      (args) => run(() => write.modifyMessage(ctx, meta, args.message_ref, opFor[name])),
    );
  }

  // ---- calendar tools ----

  const isoDateTime = z.string().describe('ISO 8601 datetime, e.g. 2026-08-24T09:00:00Z');

  server.registerTool(
    'search_events',
    {
      title: 'Search calendar events',
      description:
        'List calendar events in a time window for one account (alias) or all accounts (account="all"), optionally filtered by text. Times are UTC ISO 8601.',
      inputSchema: {
        account: z.string().default('all').describe('Account alias, or "all"'),
        from: isoDateTime,
        to: isoDateTime,
        query: z.string().optional().describe('Filter by title/location text'),
        limit: z.number().int().min(1).max(100).optional(),
      },
    },
    (args) =>
      run(() =>
        calendar.searchEvents(ctx, meta, {
          account: args.account,
          fromDate: args.from,
          toDate: args.to,
          query: args.query,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    'create_event',
    {
      title: 'Create a calendar event',
      description:
        'Create an event on the named account\'s primary calendar. Requires the calendar.write permission and an account connected with calendar write access. Attendees (if any) receive invitations from that account.',
      inputSchema: {
        account: z.string().describe('Account alias whose calendar gets the event (required)'),
        title: z.string().describe('Event title'),
        start: z.string().describe('Start: ISO datetime (UTC), or YYYY-MM-DD with all_day'),
        end: z.string().describe('End: ISO datetime (UTC), or YYYY-MM-DD with all_day (exclusive)'),
        all_day: z.boolean().optional(),
        location: z.string().optional(),
        description: z.string().optional(),
        attendees: z.array(z.string()).optional().describe('Attendee email addresses'),
      },
    },
    (args) =>
      run(() =>
        calendar.createEvent(ctx, meta, {
          account: args.account,
          title: args.title,
          start: args.start,
          end: args.end,
          allDay: args.all_day,
          location: args.location,
          description: args.description,
          attendees: args.attendees,
        }),
      ),
  );

  server.registerTool(
    'find_free_time',
    {
      title: 'Find free time across calendars',
      description:
        'Compute unified availability across one or ALL connected calendars: merged busy intervals plus open slots of at least the requested duration. This is the cross-account scheduling tool — pass account="all" to respect every calendar at once.',
      inputSchema: {
        account: z.string().default('all').describe('Account alias, or "all" for every calendar'),
        from: isoDateTime,
        to: isoDateTime,
        duration_minutes: z.number().int().min(5).max(24 * 60).describe('Minimum slot length in minutes'),
      },
    },
    (args) =>
      run(() =>
        calendar.findFreeTime(ctx, meta, {
          account: args.account,
          fromDate: args.from,
          toDate: args.to,
          durationMinutes: args.duration_minutes,
        }),
      ),
  );

  // ---- documents (Google Drive/Docs) ----

  server.registerTool(
    'search_files',
    {
      title: 'Search documents & files',
      description:
        'Search Google Drive files and Docs by text across one account (alias) or all accounts (account="all"). Returns file metadata with opaque file_ref identifiers for get_document.',
      inputSchema: {
        account: z.string().default('all').describe('Account alias, or "all"'),
        query: z.string().describe('Search text (matches file names and full content)'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 20)'),
      },
    },
    (args) => run(() => drive.searchFiles(ctx, meta, { account: args.account, query: args.query, limit: args.limit })),
  );

  server.registerTool(
    'get_document',
    {
      title: 'Read a document',
      description:
        'Read a file by its opaque file_ref: Google Docs as markdown, Sheets as CSV, Slides and text files as plain text. Binary files return metadata and a link only.',
      inputSchema: { file_ref: z.string().describe('Opaque file reference from search_files') },
    },
    (args) => run(() => drive.getDocument(ctx, meta, args.file_ref)),
  );

  // ---- composed cross-account tools ----

  server.registerTool(
    'search_all',
    {
      title: 'Search everything',
      description:
        'Federated search across EVERY connected account and service at once: email, documents, and calendar events (±90 days). The one-call answer to "find anything about X". Sections this client lacks permission for are listed under "skipped".',
      inputSchema: {
        query: z.string().describe('Search text'),
        limit: z.number().int().min(1).max(25).optional().describe('Max results per section (default 10)'),
      },
    },
    (args) => run(() => composed.searchAll(ctx, meta, { query: args.query, limit: args.limit })),
  );

  server.registerTool(
    'daily_brief',
    {
      title: 'Daily brief',
      description:
        'One call for a morning briefing across ALL accounts: unread mail since the day started plus the day\'s calendar events. Pass day_start/day_end in the user\'s local day, expressed as ISO datetimes (e.g. 2026-08-24T06:00:00-06:00 to 2026-08-25T00:00:00-06:00).',
      inputSchema: {
        day_start: z.string().describe('ISO datetime the brief covers from'),
        day_end: z.string().describe('ISO datetime the brief covers to'),
        unread_limit: z.number().int().min(1).max(50).optional().describe('Max unread messages (default 25)'),
      },
    },
    (args) => run(() => composed.dailyBrief(ctx, meta, { dayStart: args.day_start, dayEnd: args.day_end, unreadLimit: args.unread_limit })),
  );

  return mcp;
}
