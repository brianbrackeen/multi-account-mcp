import {
  ProviderError,
  type ComposeInput,
  type EmailAddress,
  type FetchLike,
  type MailProvider,
  type MailSearchParams,
  type ProviderDraft,
  type ProviderMessage,
  type ProviderMessageSummary,
  type ProviderThread,
  type ReplyDraftInput,
  type AttachmentMeta,
} from '../types.js';
import { buildMimeMessage, replySubject, toBase64Url } from '../mime.js';

const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const SEARCH_CONCURRENCY = 5;

type TokenProvider = () => Promise<string>;

// Only fixed Google API error codes can leave the provider adapter.
const GMAIL_403_REASONS = new Set([
  'ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'SERVICE_DISABLED', 'API_DISABLED',
  'RATE_LIMIT_EXCEEDED', 'USER_RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED',
  'insufficientPermissions', 'forbidden', 'domainPolicy', 'accessNotConfigured',
  'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded',
]);

export type GmailForbiddenReporter = (event: { status: 403; reasons: string[] }) => void;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

async function gmailForbiddenReasons(res: Response): Promise<string[]> {
  let error: Record<string, unknown>;
  try {
    error = asRecord(asRecord(await res.json()).error);
  } catch {
    return [];
  }
  const reasons = new Set<string>();
  function add(value: unknown) {
    if (typeof value === 'string' && GMAIL_403_REASONS.has(value)) reasons.add(value);
  }
  for (const entry of Array.isArray(error.errors) ? error.errors : []) {
    add(asRecord(entry).reason);
  }
  for (const entry of Array.isArray(error.details) ? error.details : []) {
    const detail = asRecord(entry);
    if (detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo') add(detail.reason);
  }
  return [...reasons];
}

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailPart;
}

export class GoogleMailProvider implements MailProvider {
  constructor(
    private fetchFn: FetchLike,
    private token: TokenProvider,
    private reportForbidden?: GmailForbiddenReporter,
  ) {}

  private async api<T>(path: string, init?: RequestInit): Promise<T> {
    const accessToken = await this.token();
    let res: Response;
    try {
      res = await this.fetchFn(`${BASE}${path}`, {
        ...init,
        headers: { authorization: `Bearer ${accessToken}`, ...(init?.headers ?? {}) },
      });
    } catch {
      throw new ProviderError('Could not reach Gmail API', 'network');
    }
    if (res.status === 401) throw new ProviderError('Gmail rejected the access token', 'reconnect_required', 401);
    if (res.status === 403) {
      if (this.reportForbidden) {
        try {
          this.reportForbidden({ status: 403, reasons: await gmailForbiddenReasons(res) });
        } catch {
          // A diagnostics failure must not change the client-facing error.
        }
      }
      throw new ProviderError('Gmail permission denied for this operation', 'auth', 403);
    }
    if (res.status === 404) throw new ProviderError('Not found', 'not_found', 404);
    if (res.status === 429) throw new ProviderError('Gmail rate limit hit', 'rate_limit', 429);
    if (!res.ok) throw new ProviderError(`Gmail API error (${res.status})`, 'provider', res.status);
    return (await res.json()) as T;
  }

  async search(params: MailSearchParams): Promise<ProviderMessageSummary[]> {
    const q = buildGmailQuery(params);
    const query = new URLSearchParams({ maxResults: String(params.limit) });
    if (q) query.set('q', q);
    const list = await this.api<{ messages?: { id: string; threadId: string }[] }>(
      `/messages?${query.toString()}`,
    );
    const ids = (list.messages ?? []).map((m) => m.id);
    const results: ProviderMessageSummary[] = [];
    for (let i = 0; i < ids.length; i += SEARCH_CONCURRENCY) {
      const batch = await Promise.all(
        ids.slice(i, i + SEARCH_CONCURRENCY).map((id) =>
          this.api<GmailMessage>(
            `/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
          ),
        ),
      );
      for (const msg of batch) results.push(toSummary(msg));
    }
    return results;
  }

  async getMessage(messageId: string): Promise<ProviderMessage> {
    const msg = await this.api<GmailMessage>(`/messages/${encodeURIComponent(messageId)}?format=full`);
    return toFullMessage(msg);
  }

  async getThread(threadId: string): Promise<ProviderThread> {
    const thread = await this.api<{ id: string; messages?: GmailMessage[] }>(
      `/threads/${encodeURIComponent(threadId)}?format=full`,
    );
    const messages = (thread.messages ?? []).map(toFullMessage);
    return { threadId: thread.id, subject: messages[0]?.subject ?? '', messages };
  }

  // ---- write operations ----

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.api<T>(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async createDraft(input: ComposeInput): Promise<ProviderDraft> {
    const raw = toBase64Url(buildMimeMessage(input));
    const draft = await this.post<{ id: string; message: { id: string } }>('/drafts', { message: { raw } });
    return { draftId: draft.id, messageId: draft.message.id };
  }

  async createReplyDraft(input: ReplyDraftInput): Promise<ProviderDraft> {
    // Fetch the original's threading/addressing headers server-side; the
    // reply always goes back on the original's thread from its own account.
    const original = await this.api<GmailMessage>(
      `/messages/${encodeURIComponent(input.originalMessageId)}?format=metadata&metadataHeaders=Message-ID&metadataHeaders=References&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Reply-To&metadataHeaders=To&metadataHeaders=Cc`,
    );
    const h = (name: string) => original.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value ?? '';
    const messageIdHeader = h('Message-ID');
    const replyTo = parseAddressList(h('Reply-To'));
    const from = parseAddressList(h('From'));
    const to = (replyTo.length ? replyTo : from).map((a) => a.address);
    const cc = input.replyAll ? [...parseAddressList(h('To')), ...parseAddressList(h('Cc'))].map((a) => a.address) : [];

    const raw = toBase64Url(
      buildMimeMessage({
        to,
        cc: cc.length ? cc : undefined,
        subject: replySubject(h('Subject')),
        bodyText: input.bodyText,
        inReplyTo: messageIdHeader || undefined,
        references: [h('References'), messageIdHeader].filter(Boolean).join(' ') || undefined,
      }),
    );
    const draft = await this.post<{ id: string; message: { id: string } }>('/drafts', {
      message: { raw, threadId: original.threadId },
    });
    return { draftId: draft.id, messageId: draft.message.id };
  }

  async sendDraft(draftId: string): Promise<{ messageId: string }> {
    const sent = await this.post<{ id: string }>('/drafts/send', { id: draftId });
    return { messageId: sent.id };
  }

  async sendEmail(input: ComposeInput): Promise<{ messageId: string }> {
    const raw = toBase64Url(buildMimeMessage(input));
    const sent = await this.post<{ id: string }>('/messages/send', { raw });
    return { messageId: sent.id };
  }

  async setRead(messageId: string, read: boolean): Promise<void> {
    await this.post(`/messages/${encodeURIComponent(messageId)}/modify`, {
      ...(read ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] }),
    });
  }

  async archive(messageId: string): Promise<void> {
    await this.post(`/messages/${encodeURIComponent(messageId)}/modify`, { removeLabelIds: ['INBOX'] });
  }

  async trash(messageId: string): Promise<void> {
    await this.post(`/messages/${encodeURIComponent(messageId)}/trash`, {});
  }
}

export function buildGmailQuery(params: MailSearchParams): string {
  const parts: string[] = [];
  if (params.query) parts.push(params.query);
  if (params.fromDate) parts.push(`after:${params.fromDate.replaceAll('-', '/')}`);
  if (params.toDate) parts.push(`before:${params.toDate.replaceAll('-', '/')}`);
  if (params.unread) parts.push('is:unread');
  if (params.folder) parts.push(`in:${params.folder}`);
  return parts.join(' ');
}

function header(msg: GmailMessage, name: string): string {
  return msg.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}

// "Name <a@b.c>, d@e.f" → EmailAddress[]
export function parseAddressList(value: string): EmailAddress[] {
  if (!value.trim()) return [];
  const out: EmailAddress[] = [];
  // Split on commas not inside quotes.
  const pieces = value.match(/(?:[^,"]|"[^"]*")+/g) ?? [];
  for (const piece of pieces) {
    const m = piece.match(/^\s*(?:"?([^"<]*)"?\s*)?<([^>]+)>\s*$/);
    if (m) {
      out.push({ name: m[1]?.trim() || null, address: m[2]!.trim() });
    } else if (piece.trim()) {
      out.push({ name: null, address: piece.trim() });
    }
  }
  return out;
}

function toSummary(msg: GmailMessage): ProviderMessageSummary {
  const from = parseAddressList(header(msg, 'From'));
  return {
    messageId: msg.id,
    threadId: msg.threadId,
    from: from[0] ?? null,
    to: parseAddressList(header(msg, 'To')),
    subject: header(msg, 'Subject'),
    receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : '',
    snippet: msg.snippet ?? '',
    unread: msg.labelIds?.includes('UNREAD') ?? false,
    hasAttachments: hasAttachmentParts(msg.payload),
  };
}

function toFullMessage(msg: GmailMessage): ProviderMessage {
  const bodies = extractBodies(msg.payload);
  return {
    ...toSummary(msg),
    cc: parseAddressList(header(msg, 'Cc')),
    bodyText: bodies.text,
    bodyHtml: bodies.html,
    attachments: collectAttachments(msg.payload),
  };
}

function decodeBody(data: string | undefined): string | null {
  if (!data) return null;
  return Buffer.from(data, 'base64url').toString('utf8');
}

function extractBodies(part: GmailPart | undefined): { text: string | null; html: string | null } {
  let text: string | null = null;
  let html: string | null = null;
  const walk = (p: GmailPart | undefined): void => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && !p.filename && text === null) text = decodeBody(p.body?.data);
    if (p.mimeType === 'text/html' && !p.filename && html === null) html = decodeBody(p.body?.data);
    for (const child of p.parts ?? []) walk(child);
  };
  walk(part);
  return { text, html };
}

function collectAttachments(part: GmailPart | undefined): AttachmentMeta[] {
  const out: AttachmentMeta[] = [];
  const walk = (p: GmailPart | undefined): void => {
    if (!p) return;
    if (p.filename && p.body?.attachmentId) {
      out.push({ filename: p.filename, contentType: p.mimeType ?? 'application/octet-stream', size: p.body.size ?? 0 });
    }
    for (const child of p.parts ?? []) walk(child);
  };
  walk(part);
  return out;
}

function hasAttachmentParts(part: GmailPart | undefined): boolean {
  if (!part) return false;
  if (part.filename && part.body?.attachmentId) return true;
  return (part.parts ?? []).some(hasAttachmentParts);
}
