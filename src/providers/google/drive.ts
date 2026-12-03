import { ProviderError, type FetchLike } from '../types.js';

const BASE = 'https://www.googleapis.com/drive/v3';
const MAX_CONTENT_CHARS = 50_000;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024;

type TokenProvider = () => Promise<string>;

export interface DriveFile {
  fileId: string;
  name: string;
  mimeType: string;
  kind: string; // human-friendly: document | spreadsheet | presentation | pdf | text | file | folder
  modifiedAt: string;
  size: number | null;
  webViewLink: string | null;
  owners: string[];
}

export interface DriveDocument {
  file: DriveFile;
  content: string | null;
  contentFormat: 'markdown' | 'text' | 'csv' | null;
  truncated: boolean;
  note: string | null;
}

const GOOGLE_DOC = 'application/vnd.google-apps.document';
const GOOGLE_SHEET = 'application/vnd.google-apps.spreadsheet';
const GOOGLE_SLIDES = 'application/vnd.google-apps.presentation';
const GOOGLE_FOLDER = 'application/vnd.google-apps.folder';

export function kindForMime(mimeType: string): string {
  if (mimeType === GOOGLE_DOC) return 'document';
  if (mimeType === GOOGLE_SHEET) return 'spreadsheet';
  if (mimeType === GOOGLE_SLIDES) return 'presentation';
  if (mimeType === GOOGLE_FOLDER) return 'folder';
  if (mimeType === 'application/pdf') return 'pdf';
  if (mimeType.startsWith('text/') || mimeType === 'application/json') return 'text';
  return 'file';
}

export class GoogleDriveProvider {
  constructor(
    private fetchFn: FetchLike,
    private token: TokenProvider,
  ) {}

  private async request(path: string): Promise<Response> {
    const accessToken = await this.token();
    let res: Response;
    try {
      res = await this.fetchFn(`${BASE}${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
    } catch {
      throw new ProviderError('Could not reach Google Drive API', 'network');
    }
    if (res.status === 401) throw new ProviderError('Google Drive rejected the access token', 'reconnect_required', 401);
    if (res.status === 403) throw new ProviderError('Google Drive permission denied', 'auth', 403);
    if (res.status === 404) throw new ProviderError('Not found', 'not_found', 404);
    if (res.status === 429) throw new ProviderError('Google Drive rate limit hit', 'rate_limit', 429);
    if (!res.ok) throw new ProviderError(`Google Drive API error (${res.status})`, 'provider', res.status);
    return res;
  }

  private async api<T>(path: string): Promise<T> {
    return (await (await this.request(path)).json()) as T;
  }

  async searchFiles(params: { query: string; limit: number }): Promise<DriveFile[]> {
    // Escape single quotes/backslashes inside the Drive query string literal.
    const escaped = params.query.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `trashed = false and (fullText contains '${escaped}' or name contains '${escaped}')`;
    const query = new URLSearchParams({
      q,
      pageSize: String(params.limit),
      orderBy: 'modifiedTime desc',
      fields: 'files(id,name,mimeType,modifiedTime,size,webViewLink,owners(emailAddress))',
    });
    const data = await this.api<{
      files?: { id: string; name: string; mimeType: string; modifiedTime?: string; size?: string; webViewLink?: string; owners?: { emailAddress?: string }[] }[];
    }>(`/files?${query.toString()}`);
    return (data.files ?? []).map((f) => ({
      fileId: f.id,
      name: f.name,
      mimeType: f.mimeType,
      kind: kindForMime(f.mimeType),
      modifiedAt: f.modifiedTime ?? '',
      size: f.size ? Number(f.size) : null,
      webViewLink: f.webViewLink ?? null,
      owners: (f.owners ?? []).map((o) => o.emailAddress).filter((e): e is string => Boolean(e)),
    }));
  }

  async getDocument(fileId: string): Promise<DriveDocument> {
    const meta = await this.api<{
      id: string; name: string; mimeType: string; modifiedTime?: string; size?: string; webViewLink?: string; owners?: { emailAddress?: string }[];
    }>(`/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,modifiedTime,size,webViewLink,owners(emailAddress)`);
    const file: DriveFile = {
      fileId: meta.id,
      name: meta.name,
      mimeType: meta.mimeType,
      kind: kindForMime(meta.mimeType),
      modifiedAt: meta.modifiedTime ?? '',
      size: meta.size ? Number(meta.size) : null,
      webViewLink: meta.webViewLink ?? null,
      owners: (meta.owners ?? []).map((o) => o.emailAddress).filter((e): e is string => Boolean(e)),
    };

    if (meta.mimeType === GOOGLE_DOC) {
      return this.exported(file, 'text/markdown', 'markdown');
    }
    if (meta.mimeType === GOOGLE_SHEET) {
      return this.exported(file, 'text/csv', 'csv');
    }
    if (meta.mimeType === GOOGLE_SLIDES) {
      return this.exported(file, 'text/plain', 'text');
    }
    if (meta.mimeType.startsWith('text/') || meta.mimeType === 'application/json') {
      if (file.size !== null && file.size > MAX_DOWNLOAD_BYTES) {
        return { file, content: null, contentFormat: null, truncated: false, note: 'File too large to read inline' };
      }
      const res = await this.request(`/files/${encodeURIComponent(fileId)}?alt=media`);
      return finalize(file, await res.text(), 'text');
    }
    return {
      file,
      content: null,
      contentFormat: null,
      truncated: false,
      note: `Content of type ${meta.mimeType} cannot be read inline; metadata and link only`,
    };
  }

  private async exported(file: DriveFile, mime: string, format: 'markdown' | 'csv' | 'text'): Promise<DriveDocument> {
    const res = await this.request(`/files/${encodeURIComponent(file.fileId)}/export?mimeType=${encodeURIComponent(mime)}`);
    return finalize(file, await res.text(), format);
  }
}

function finalize(file: DriveFile, content: string, format: 'markdown' | 'csv' | 'text'): DriveDocument {
  const truncated = content.length > MAX_CONTENT_CHARS;
  return {
    file,
    content: truncated ? content.slice(0, MAX_CONTENT_CHARS) : content,
    contentFormat: format,
    truncated,
    note: truncated ? `Content truncated to ${MAX_CONTENT_CHARS} characters` : null,
  };
}
