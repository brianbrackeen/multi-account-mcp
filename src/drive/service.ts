import { GoogleDriveProvider, type DriveDocument, type DriveFile } from '../providers/google/drive.js';
import { fileRef } from '../providers/refs.js';
import { getValidAccessToken } from '../providers/tokens.js';
import { markSuccess } from '../providers/tokens.js';
import { recordActivity } from '../activity/log.js';
import { clientHasPermission, clientMayUseConnection, type McpClient } from '../mcp/clients.js';
import { activeConnections, getConnectionByAlias, type ConnectionRow } from '../connections/service.js';
import { MailServiceError, categorize, type MailCtx } from '../mail/service.js';

const MAX_RESULTS = 50;

interface CallMeta {
  client: McpClient;
  ip?: string | undefined;
}

function hasDriveService(conn: ConnectionRow): boolean {
  return (JSON.parse(conn.services) as string[]).includes('drive');
}

function driveProviderFor(ctx: MailCtx, conn: ConnectionRow): GoogleDriveProvider {
  if (conn.provider !== 'google') {
    throw new MailServiceError(`Account "${conn.alias}" does not support document search yet`, 'invalid');
  }
  return new GoogleDriveProvider(ctx.fetchFn, () => getValidAccessToken(ctx.db, ctx.key, ctx.fetchFn, conn));
}

function allowedDriveConnections(ctx: MailCtx, meta: CallMeta): ConnectionRow[] {
  return activeConnections(ctx.db).filter((c) => clientMayUseConnection(meta.client, c.id) && hasDriveService(c));
}

function resolveDriveConnection(ctx: MailCtx, meta: CallMeta, alias: string): ConnectionRow {
  const conn = getConnectionByAlias(ctx.db, alias);
  if (!conn || !clientMayUseConnection(meta.client, conn.id) || conn.status === 'disconnected') {
    throw new MailServiceError(`No connected account with alias "${alias}"`, 'not_found');
  }
  if (!hasDriveService(conn)) {
    throw new MailServiceError(`Account "${alias}" has no Drive access — reconnect it with Drive enabled`, 'invalid');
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

export interface FileOut extends Omit<DriveFile, 'fileId'> {
  fileRef: string;
  accountAlias: string;
}

export async function searchFiles(
  ctx: MailCtx,
  meta: CallMeta,
  input: { account: string; query: string; limit?: number | undefined },
): Promise<FileOut[]> {
  if (!clientHasPermission(meta.client, 'drive.read')) {
    throw new MailServiceError('This MCP client does not have the "drive.read" permission', 'denied');
  }
  if (!input.query.trim()) throw new MailServiceError('A search query is required', 'invalid');
  const started = Date.now();
  const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_RESULTS);
  const targets =
    input.account === 'all' ? allowedDriveConnections(ctx, meta) : [resolveDriveConnection(ctx, meta, input.account)];

  const perAccount = await Promise.all(
    targets.map(async (conn) => {
      try {
        const files = await driveProviderFor(ctx, conn).searchFiles({ query: input.query, limit });
        markSuccess(ctx.db, conn.id);
        log(ctx, meta, 'drive.search', conn, started, 'success', { resultCount: files.length });
        return files.map((f) => sealFile(ctx, conn, f));
      } catch (err) {
        log(ctx, meta, 'drive.search', conn, started, 'error', { errorCategory: categorize(err) });
        if (input.account === 'all') return [];
        throw err;
      }
    }),
  );

  return perAccount
    .flat()
    .sort((a, b) => (a.modifiedAt < b.modifiedAt ? 1 : -1))
    .slice(0, limit);
}

export interface DocumentOut extends Omit<DriveDocument, 'file'> {
  file: FileOut;
}

export async function getDocument(ctx: MailCtx, meta: CallMeta, ref: string): Promise<DocumentOut> {
  if (!clientHasPermission(meta.client, 'drive.read')) {
    throw new MailServiceError('This MCP client does not have the "drive.read" permission', 'denied');
  }
  const started = Date.now();
  let opened: { connectionId: number; fileId: string };
  try {
    opened = fileRef.open(ref, ctx.key);
  } catch {
    throw new MailServiceError('Invalid file reference', 'invalid');
  }
  const conn = activeConnections(ctx.db).find((c) => c.id === opened.connectionId);
  if (!conn || !clientMayUseConnection(meta.client, conn.id)) {
    throw new MailServiceError('The referenced account is not available to this client', 'not_found');
  }
  try {
    const doc = await driveProviderFor(ctx, conn).getDocument(opened.fileId);
    markSuccess(ctx.db, conn.id);
    log(ctx, meta, 'drive.read', conn, started, 'success');
    return { ...doc, file: sealFile(ctx, conn, doc.file) };
  } catch (err) {
    log(ctx, meta, 'drive.read', conn, started, 'error', { errorCategory: categorize(err) });
    throw err;
  }
}

function sealFile(ctx: MailCtx, conn: ConnectionRow, f: DriveFile): FileOut {
  const { fileId, ...rest } = f;
  return { ...rest, fileRef: fileRef.seal(conn.id, fileId, ctx.key), accountAlias: conn.alias };
}
