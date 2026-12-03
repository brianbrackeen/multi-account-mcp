import { mailProviderFor } from '../providers/registry.js';
import { draftRef, messageRef } from '../providers/refs.js';
import { isValidEmail } from '../providers/mime.js';
import { markSuccess } from '../providers/tokens.js';
import { recordActivity } from '../activity/log.js';
import type { McpClient } from '../mcp/clients.js';
import { clientHasPermission } from '../mcp/clients.js';
import type { Permission } from '../mcp/permissions.js';
import {
  MailServiceError,
  categorize,
  openMessageRef,
  requireAllowedConnection,
  requireConnectionCapability,
  resolveMailConnection,
  type MailCtx,
} from './service.js';
import type { ConnectionRow } from '../connections/service.js';

interface CallMeta {
  client: McpClient;
  ip?: string | undefined;
}

function requirePermission(meta: CallMeta, permission: Permission): void {
  if (!clientHasPermission(meta.client, permission)) {
    throw new MailServiceError(`This MCP client does not have the "${permission}" permission`, 'denied');
  }
}

function validateRecipients(to: string[], cc: string[] | undefined): void {
  if (to.length === 0) throw new MailServiceError('At least one recipient is required', 'invalid');
  for (const a of [...to, ...(cc ?? [])]) {
    if (!isValidEmail(a)) throw new MailServiceError(`"${a}" is not a valid email address`, 'invalid');
  }
}

function log(
  ctx: MailCtx,
  meta: CallMeta,
  action: string,
  conn: ConnectionRow | null,
  started: number,
  status: 'success' | 'error' | 'denied',
  errorCategory?: string,
): void {
  recordActivity(ctx.db, {
    clientId: meta.client.id,
    connectionId: conn?.id ?? null,
    accountAlias: conn?.alias ?? null,
    action,
    status,
    durationMs: Date.now() - started,
    errorCategory,
    ip: meta.ip,
  });
}

async function withConnection<T>(
  ctx: MailCtx,
  meta: CallMeta,
  action: string,
  conn: ConnectionRow,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await fn();
    markSuccess(ctx.db, conn.id);
    log(ctx, meta, action, conn, started, 'success');
    return result;
  } catch (err) {
    log(ctx, meta, action, conn, started, err instanceof MailServiceError && err.code === 'denied' ? 'denied' : 'error', categorize(err));
    throw err;
  }
}

export interface ComposeArgs {
  account: string; // explicit alias — REQUIRED for new mail
  to: string[];
  cc?: string[] | undefined;
  subject: string;
  bodyText: string;
}

export interface DraftInfo {
  draftRef: string;
  accountAlias: string;
  provider: string;
}

export async function createDraft(ctx: MailCtx, meta: CallMeta, args: ComposeArgs): Promise<DraftInfo> {
  requirePermission(meta, 'mail.draft');
  const conn = resolveMailConnection(ctx, meta, args.account);
  requireConnectionCapability(conn, 'draft');
  validateRecipients(args.to, args.cc);
  return withConnection(ctx, meta, 'mail.draft.create', conn, async () => {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    const draft = await provider.createDraft({ to: args.to, cc: args.cc, subject: args.subject, bodyText: args.bodyText });
    return { draftRef: draftRef.seal(conn.id, draft.draftId, ctx.key), accountAlias: conn.alias, provider: conn.provider };
  });
}

export interface ReplyArgs {
  messageRef: string;
  bodyText: string;
  replyAll?: boolean | undefined;
}

// Wrong-account protection (release-blocking): the reply is
// created on the connection sealed inside the message reference. There is no
// account parameter — a client cannot override the originating mailbox.
export async function createReplyDraft(ctx: MailCtx, meta: CallMeta, args: ReplyArgs): Promise<DraftInfo> {
  requirePermission(meta, 'mail.draft');
  const { connectionId, messageId } = openMessageRef(ctx, args.messageRef);
  const conn = requireAllowedConnection(ctx, meta, connectionId);
  requireConnectionCapability(conn, 'draft');
  return withConnection(ctx, meta, 'mail.draft.reply', conn, async () => {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    const draft = await provider.createReplyDraft({ originalMessageId: messageId, bodyText: args.bodyText, replyAll: args.replyAll });
    return { draftRef: draftRef.seal(conn.id, draft.draftId, ctx.key), accountAlias: conn.alias, provider: conn.provider };
  });
}

export async function sendDraft(ctx: MailCtx, meta: CallMeta, ref: string): Promise<{ accountAlias: string; sent: true }> {
  requirePermission(meta, 'mail.send');
  let opened: { connectionId: number; draftId: string };
  try {
    opened = draftRef.open(ref, ctx.key);
  } catch {
    throw new MailServiceError('Invalid draft reference', 'invalid');
  }
  const conn = requireAllowedConnection(ctx, meta, opened.connectionId);
  requireConnectionCapability(conn, 'send');
  return withConnection(ctx, meta, 'mail.send.draft', conn, async () => {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    await provider.sendDraft(opened.draftId);
    return { accountAlias: conn.alias, sent: true as const };
  });
}

export async function sendEmail(ctx: MailCtx, meta: CallMeta, args: ComposeArgs): Promise<{ accountAlias: string; sent: true }> {
  requirePermission(meta, 'mail.send');
  const conn = resolveMailConnection(ctx, meta, args.account);
  requireConnectionCapability(conn, 'send');
  validateRecipients(args.to, args.cc);
  return withConnection(ctx, meta, 'mail.send.new', conn, async () => {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    await provider.sendEmail({ to: args.to, cc: args.cc, subject: args.subject, bodyText: args.bodyText });
    return { accountAlias: conn.alias, sent: true as const };
  });
}

type ModifyOp = 'mark_read' | 'mark_unread' | 'archive' | 'trash';

export async function modifyMessage(
  ctx: MailCtx,
  meta: CallMeta,
  ref: string,
  op: ModifyOp,
): Promise<{ accountAlias: string; done: true }> {
  requirePermission(meta, 'mail.modify');
  const { connectionId, messageId } = openMessageRef(ctx, ref);
  const conn = requireAllowedConnection(ctx, meta, connectionId);
  requireConnectionCapability(conn, 'modify');
  return withConnection(ctx, meta, `mail.modify.${op}`, conn, async () => {
    const provider = mailProviderFor(ctx.db, ctx.key, ctx.fetchFn, conn);
    if (op === 'mark_read') await provider.setRead(messageId, true);
    else if (op === 'mark_unread') await provider.setRead(messageId, false);
    else if (op === 'archive') await provider.archive(messageId);
    else await provider.trash(messageId);
    return { accountAlias: conn.alias, done: true as const };
  });
}
