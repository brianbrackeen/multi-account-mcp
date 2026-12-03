import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { openTestDb } from '../src/db/index.js';
import { upsertConnection, renameAlias } from '../src/connections/service.js';
import { createMcpClient, toClient, type McpClient } from '../src/mcp/clients.js';
import { GoogleDriveProvider, kindForMime } from '../src/providers/google/drive.js';
import * as drive from '../src/drive/service.js';
import type { MailCtx } from '../src/mail/service.js';
import type { Permission } from '../src/mcp/permissions.js';

const key = crypto.randomBytes(32);
const token = async () => 't';

const DOC_META = {
  id: 'doc1',
  name: 'Q3 Plan',
  mimeType: 'application/vnd.google-apps.document',
  modifiedTime: '2026-08-20T10:00:00Z',
  webViewLink: 'https://docs.google.com/doc1',
  owners: [{ emailAddress: 'me@x.co' }],
};

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status });
}

describe('GoogleDriveProvider', () => {
  it('searches with an escaped fullText query and normalizes results', async () => {
    let capturedUrl = '';
    const fetchFn: typeof fetch = async (input) => {
      capturedUrl = String(input);
      return json({ files: [DOC_META] });
    };
    const files = await new GoogleDriveProvider(fetchFn, token).searchFiles({ query: "bob's plan", limit: 10 });
    const decoded = decodeURIComponent(capturedUrl.replaceAll('+', ' '));
    expect(decoded).toContain("fullText contains 'bob\\'s plan'");
    expect(decoded).toContain('trashed = false');
    expect(files[0]).toMatchObject({ fileId: 'doc1', name: 'Q3 Plan', kind: 'document', owners: ['me@x.co'] });
  });

  it('exports Google Docs as markdown', async () => {
    const urls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/export')) return new Response('# Q3 Plan\n\nGrow.', { status: 200 });
      return json(DOC_META);
    };
    const doc = await new GoogleDriveProvider(fetchFn, token).getDocument('doc1');
    expect(urls.some((u) => u.includes('export?mimeType=text%2Fmarkdown'))).toBe(true);
    expect(doc.content).toContain('# Q3 Plan');
    expect(doc.contentFormat).toBe('markdown');
    expect(doc.truncated).toBe(false);
  });

  it('exports Sheets as CSV and reads plain text files via alt=media', async () => {
    const sheetMeta = { ...DOC_META, id: 's1', mimeType: 'application/vnd.google-apps.spreadsheet' };
    const fetchSheet: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/export')) {
        expect(url).toContain('text%2Fcsv');
        return new Response('a,b\n1,2', { status: 200 });
      }
      return json(sheetMeta);
    };
    const sheet = await new GoogleDriveProvider(fetchSheet, token).getDocument('s1');
    expect(sheet.contentFormat).toBe('csv');

    const txtMeta = { ...DOC_META, id: 't1', mimeType: 'text/plain', size: '10' };
    const fetchTxt: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('alt=media')) return new Response('hello text', { status: 200 });
      return json(txtMeta);
    };
    const txt = await new GoogleDriveProvider(fetchTxt, token).getDocument('t1');
    expect(txt.content).toBe('hello text');
  });

  it('returns metadata-only for binary files', async () => {
    const pdfMeta = { ...DOC_META, id: 'p1', mimeType: 'application/pdf', size: '5000' };
    const fetchFn: typeof fetch = async () => json(pdfMeta);
    const doc = await new GoogleDriveProvider(fetchFn, token).getDocument('p1');
    expect(doc.content).toBeNull();
    expect(doc.note).toContain('application/pdf');
  });

  it('kindForMime classifies common types', () => {
    expect(kindForMime('application/vnd.google-apps.document')).toBe('document');
    expect(kindForMime('application/vnd.google-apps.spreadsheet')).toBe('spreadsheet');
    expect(kindForMime('application/pdf')).toBe('pdf');
    expect(kindForMime('text/plain')).toBe('text');
    expect(kindForMime('image/png')).toBe('file');
  });
});

// ---- service level ----

const DRIVE_SCOPES = 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly';

function fixture(opts?: { permissions?: Permission[] }) {
  const db = openTestDb();
  const conn = upsertConnection(db, key, {
    provider: 'google',
    providerAccountId: 'sub-1',
    email: 'me@x.co',
    accessToken: 'tok',
    refreshToken: 'rt',
    expiresIn: 3600,
    grantedScopes: DRIVE_SCOPES,
  }).connection;
  renameAlias(db, conn.id, 'personal');
  const { client: row } = createMcpClient(db, {
    name: 'drive-client',
    permissions: opts?.permissions ?? ['drive.read'],
    allowedConnectionIds: null,
  });
  const client: McpClient = toClient(row);
  const fetchFn: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes('/files?')) return json({ files: [DOC_META] });
    if (url.includes('/export')) return new Response('# doc', { status: 200 });
    if (url.includes('/files/doc1')) return json(DOC_META);
    return json({}, 404);
  };
  const ctx: MailCtx = { db, key, fetchFn };
  return { db, ctx, client };
}

describe('drive service', () => {
  it('drive service is derived from scopes (connections.services includes drive)', () => {
    const f = fixture();
    // The fixture scopes include drive.readonly → service detected.
    const files = drive.searchFiles(f.ctx, { client: f.client }, { account: 'all', query: 'plan' });
    return expect(files).resolves.toHaveLength(1);
  });

  it('seals file refs and reads documents through them', async () => {
    const f = fixture();
    const [file] = await drive.searchFiles(f.ctx, { client: f.client }, { account: 'personal', query: 'plan' });
    expect(file!.fileRef.startsWith('fil_')).toBe(true);
    const doc = await drive.getDocument(f.ctx, { client: f.client }, file!.fileRef);
    expect(doc.content).toBe('# doc');
    expect(doc.file.accountAlias).toBe('personal');
  });

  it('denies without drive.read and rejects empty queries', async () => {
    const denied = fixture({ permissions: ['mail.read'] });
    await expect(drive.searchFiles(denied.ctx, { client: denied.client }, { account: 'all', query: 'x' })).rejects.toMatchObject({
      code: 'denied',
    });
    const f = fixture();
    await expect(drive.searchFiles(f.ctx, { client: f.client }, { account: 'all', query: '  ' })).rejects.toMatchObject({
      code: 'invalid',
    });
  });
});
