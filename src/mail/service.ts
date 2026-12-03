import type { Db } from '../db/index.js';
import type { FetchLike, MessageSummary, NormalizedMessage, NormalizedThread, ProviderMessage } from '../providers/types.js';
import { ProviderError } from '../providers/types.js';
import { mailProviderFor } from '../providers/registry.js';
import { messageRef, threadRef, RefError } from '../providers/refs.js';
import { activeConnections, getConnectionByAlias, type ConnectionRow } from '../connections/service.js';
import { clientHasPermission, clientMayUseConnection, type McpClient } from '../mcp/clients.js';
import type { Permission } from '../mcp/permissions.js';
import { recordActivity } from '../activity/log.js';
import type { GmailForbiddenReporter } from '../providers/google/gmail.js';
import { markSuccess } from '../providers/tokens.js';

export const MAX_SEARCH_LIMIT = 100;
export const DEFAULT_SEARCH_LIMIT = 25;

export class MailServiceError extends Error {
  constructor(
    message: string,
    public readonly code: 'denied' | 'not_found' | 'invalid',
  ) {
    super(message);
    this.name = 'MailServiceError';
  }
}

export interface MailCtx {
  db: Db;
  key: Buffer;
  fetchFn: FetchLike;
  gmailForbidden?: GmailForbiddenReporter;
}

interface CallMeta {
  client: McpClient;
  ip?: string | undefined;
}

function requirePermission(meta: CallMeta, permission: Permission): void {
  if (!clientHasPermission(meta.client, permission)) {
    throw new MailServiceError(`This MCP client does not have the "${permission}" permission`, 'denied');
  }
}

// Connections this client may see at all: allowlist ∩ active ∩ mail service.
function allowedMailConnections(ctx: MailCtx, meta: CallMeta): ConnectionRow[] {
  return activeConnections(ctx.db).filter(
    (c) =>
      clientMayUseConnection(meta.client, c.id) &&
      (JSON.parse(c.services) as string[]).includes('mail'),
  );
}

export function resolveMailConnection(ctx: MailCtx, meta: CallMeta, alias: string): ConnectionRow {
  const conn = getConnectionByAlias(ctx.db, alias);
  // Identical error for "doesn't exist" and "not allowed": the allowlist
  // should not be probeable.
  if (!conn || !clientMayUseConnection(meta.client, conn.id) || conn.status === 'disconnected') {
    throw new MailServiceError(`No connected account with alias "${alias}"`, 'not_found');
  }
  if (!(JSON.parse(conn.services) as string[]).includes('mail')) {
    throw new MailServiceError(`Account "${alias}" has no mail access`, 'invalid');
  }
  return conn;
}

function connectionCaps(conn: ConnectionRow): string[] {
  return JSON.parse(conn.mailCapabilities) as string[];
}

export function requireConnectionCapability(conn: ConnectionRow, cap: string): void {
  if (!connectionCaps(conn).includes(cap)) {
    throw new MailServiceError(
      `Account "${conn.alias}" was not authorized for "${cap}" — reconnect it with more access in the dashboard`,
      'denied',
    );
  }
}

function logCall(
  ctx: MailCtx,
  meta: CallMeta,
  action: string,
  conn: ConnectionRow | null,
  started: number,
  outcome: { status: 'success' | 'error' | 'denied'; resultCount?: number; errorCategory?: string },
): void {
  recordActivity(ctx.db, {
    clientId: meta.client.id,
    connectionId: conn?.id ?? null,
    accountAlias: conn?.alias ?? null,
    action,
    status: outcome.status,
    resultCount: outcome.resultCount,
    durationMs: Date.now() - started,
    errorCategory: outcome.errorCategory,
    ip: meta.ip,
  });
}

export function categorize(err: unknown): string {
  if (err instanceof ProviderError) return err.category;
  if (err instanceof MailServiceError) return err.code;
  if (err instanceof RefError) return 'invalid_ref';
  return 'internal';
}

// ---- Read operations ----

export interface AccountInfo {
  alias: string;
  provider: string;
  status: string;
  services: string[];
  mail_access: string[];
}

export function listAccounts(ctx: MailCtx, meta: CallMeta): AccountInfo[] {
  requirePermission(meta, 'mail.accounts.read');
  const started = Date.now();
  const rows = activeConnections(ctx.db)
    .filter((c) => clientMayUseConnection(meta.client, c.id))
    .map((c) => ({
      alias: c.alias,
      provider: c.provider,
      status: c.status,
      services: JSON.parse(c.services) as string[],
      mail_access: JSON.parse(c.mailCapabilities) as string[],
    }));
  logCall(ctx, meta, 'mail.accounts.read', null, started, { status: 'success', resultCount: rows.length });
  return rows;
}

export interface SearchInput {
  account: string; // alias or 'all'
  query?: string | undefined;
  fromDate?: string | undefined;
  toDate?: string | undefined;
  unread?: boolean | undefined;
  folder?: string | undefined;
  limit?: number | undefined;
}

export async function searchEmail(ctx: MailCtx, meta: CallMeta, input: SearchInput): Promise<MessageSummary[]> {
  requirePermission(meta, 'mail.search');
  const started = Date.now();
  const limit = Math.min(Math.max(input.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);

  let targets: ConnectionRow[];
  try {
    targets =
      input.account === 'all' ? allowedMailConnections(ctx, meta) : [resolveMailConnection(ctx, meta, input.account)];
  } catch (err) {
    logCall(ctx, meta, 'mail.search', null, started, { status: 'denied', errorCategory: categorize(err) });
    throw err;
  }

  const perAccount = await Promise.all(
    targets.map(async (conn) => {
      try {
        const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn, ctx.gmailForbidden);
        const results = await provider.search({
          query: input.query,
          fromDate: input.fromDate,
          toDate: input.toDate,
          unread: input.unread,
          folder: input.folder,
          limit,
        });
        markSuccess(ctx.db, conn.id);
        logCall(ctx, meta, 'mail.search', conn, started, { status: 'success', resultCount: results.length });
        return results.map((r) => sealSummary(ctx, conn, r));
      } catch (err) {
        logCall(ctx, meta, 'mail.search', conn, started, { status: 'error', errorCategory: categorize(err) });
        // account=all should degrade gracefully when one account is broken.
        if (input.account === 'all') return [];
        throw err;
      }
    }),
  );

  return perAccount
    .flat()
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))
    .slice(0, limit);
}

export async function getMessage(ctx: MailCtx, meta: CallMeta, ref: string): Promise<NormalizedMessage> {
  requirePermission(meta, 'mail.read');
  const started = Date.now();
  const { connectionId, messageId } = openMessageRef(ctx, ref);
  const conn = requireAllowedConnection(ctx, meta, connectionId);
  try {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn, ctx.gmailForbidden);
    const msg = await provider.getMessage(messageId);
    markSuccess(ctx.db, conn.id);
    logCall(ctx, meta, 'mail.read', conn, started, { status: 'success', resultCount: 1 });
    return sealMessage(ctx, conn, msg);
  } catch (err) {
    logCall(ctx, meta, 'mail.read', conn, started, { status: 'error', errorCategory: categorize(err) });
    throw err;
  }
}

export async function getThread(ctx: MailCtx, meta: CallMeta, ref: string): Promise<NormalizedThread> {
  requirePermission(meta, 'mail.read');
  const started = Date.now();
  let opened: { connectionId: number; threadId: string };
  try {
    opened = threadRef.open(ref, ctx.key);
  } catch {
    throw new MailServiceError('Invalid thread reference', 'invalid');
  }
  const conn = requireAllowedConnection(ctx, meta, opened.connectionId);
  try {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn, ctx.gmailForbidden);
    const thread = await provider.getThread(opened.threadId);
    markSuccess(ctx.db, conn.id);
    logCall(ctx, meta, 'mail.read', conn, started, { status: 'success', resultCount: thread.messages.length });
    return {
      threadRef: ref,
      accountAlias: conn.alias,
      provider: conn.provider,
      subject: thread.subject,
      messages: thread.messages.map((m) => sealMessage(ctx, conn, m)),
    };
  } catch (err) {
    logCall(ctx, meta, 'mail.read', conn, started, { status: 'error', errorCategory: categorize(err) });
    throw err;
  }
}

// ---- shared internals (also used by the write operations in mail/write.ts) ----

export function openMessageRef(ctx: MailCtx, ref: string): { connectionId: number; messageId: string } {
  try {
    return messageRef.open(ref, ctx.key);
  } catch {
    throw new MailServiceError('Invalid message reference', 'invalid');
  }
}

export function requireAllowedConnection(ctx: MailCtx, meta: CallMeta, connectionId: number): ConnectionRow {
  const conn = activeConnections(ctx.db).find((c) => c.id === connectionId);
  if (!conn || !clientMayUseConnection(meta.client, conn.id)) {
    throw new MailServiceError('The referenced account is not available to this client', 'not_found');
  }
  return conn;
}

function sealSummary(ctx: MailCtx, conn: ConnectionRow, r: { messageId: string; threadId: string } & Omit<MessageSummary, 'messageRef' | 'threadRef' | 'accountAlias' | 'provider'>): MessageSummary {
  const { messageId, threadId, ...rest } = r;
  return {
    ...rest,
    messageRef: messageRef.seal(conn.id, messageId, ctx.key),
    threadRef: threadRef.seal(conn.id, threadId, ctx.key),
    accountAlias: conn.alias,
    provider: conn.provider,
  };
}

function sealMessage(ctx: MailCtx, conn: ConnectionRow, m: ProviderMessage): NormalizedMessage {
  const { messageId, threadId, ...rest } = m;
  return {
    ...rest,
    messageRef: messageRef.seal(conn.id, messageId, ctx.key),
    threadRef: threadRef.seal(conn.id, threadId, ctx.key),
    accountAlias: conn.alias,
    provider: conn.provider,
  };
}
