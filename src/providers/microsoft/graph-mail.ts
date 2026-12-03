import {
  ProviderError,
  type AttachmentMeta,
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
} from '../types.js';

const BASE = 'https://graph.microsoft.com/v1.0/me';

type TokenProvider = () => Promise<string>;

interface GraphRecipient {
  emailAddress?: { name?: string; address?: string };
}

interface GraphMessage {
  id: string;
  conversationId?: string;
  subject?: string;
  from?: GraphRecipient;
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  receivedDateTime?: string;
  bodyPreview?: string;
  isRead?: boolean;
  hasAttachments?: boolean;
  body?: { contentType?: string; content?: string };
}

export class MicrosoftMailProvider implements MailProvider {
  constructor(
    private fetchFn: FetchLike,
    private token: TokenProvider,
  ) {}

  private async api<T>(pathAndQuery: string, init?: RequestInit): Promise<T> {
    const accessToken = await this.token();
    let res: Response;
    try {
      res = await this.fetchFn(`${BASE}${pathAndQuery}`, {
        ...init,
        headers: { authorization: `Bearer ${accessToken}`, ...(init?.headers ?? {}) },
      });
    } catch {
      throw new ProviderError('Could not reach Microsoft Graph', 'network');
    }
    if (res.status === 401) throw new ProviderError('Graph rejected the access token', 'reconnect_required', 401);
    if (res.status === 403) throw new ProviderError('Graph permission denied for this operation', 'auth', 403);
    if (res.status === 404) throw new ProviderError('Not found', 'not_found', 404);
    if (res.status === 429) throw new ProviderError('Graph rate limit hit', 'rate_limit', 429);
    if (!res.ok) throw new ProviderError(`Graph API error (${res.status})`, 'provider', res.status);
    if (res.status === 202 || res.status === 204) return undefined as T;
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async search(params: MailSearchParams): Promise<ProviderMessageSummary[]> {
    const select =
      '$select=id,conversationId,subject,from,toRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments';
    const top = `$top=${params.limit}`;
    const folder = params.folder ? `/mailFolders/${encodeURIComponent(params.folder)}` : '';

    // Graph constraint: $search cannot combine with $filter. When a free-text
    // query is present it wins and the remaining params are applied in code.
    if (params.query) {
      const data = await this.api<{ value: GraphMessage[] }>(
        `${folder}/messages?${select}&${top}&$search=${encodeURIComponent(`"${params.query.replaceAll('"', '')}"`)}`,
        { headers: { ConsistencyLevel: 'eventual' } },
      );
      let items = data.value.map(toSummary);
      if (params.unread) items = items.filter((m) => m.unread);
      if (params.fromDate) items = items.filter((m) => m.receivedAt >= `${params.fromDate}T00:00:00Z`);
      if (params.toDate) items = items.filter((m) => m.receivedAt <= `${params.toDate}T23:59:59Z`);
      return items;
    }

    const filters: string[] = [];
    if (params.unread) filters.push('isRead eq false');
    if (params.fromDate) filters.push(`receivedDateTime ge ${params.fromDate}T00:00:00Z`);
    if (params.toDate) filters.push(`receivedDateTime le ${params.toDate}T23:59:59Z`);
    const filter = filters.length ? `&$filter=${encodeURIComponent(filters.join(' and '))}` : '';
    const data = await this.api<{ value: GraphMessage[] }>(
      `${folder}/messages?${select}&${top}&$orderby=receivedDateTime desc${filter}`,
    );
    return data.value.map(toSummary);
  }

  async getMessage(messageId: string): Promise<ProviderMessage> {
    const msg = await this.api<GraphMessage>(
      `/messages/${encodeURIComponent(messageId)}?$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments,body`,
    );
    const attachments = msg.hasAttachments ? await this.getAttachmentMeta(messageId) : [];
    return toFullMessage(msg, attachments);
  }

  private async getAttachmentMeta(messageId: string): Promise<AttachmentMeta[]> {
    const data = await this.api<{ value: { name?: string; contentType?: string; size?: number }[] }>(
      `/messages/${encodeURIComponent(messageId)}/attachments?$select=name,contentType,size`,
    );
    return data.value.map((a) => ({
      filename: a.name ?? 'attachment',
      contentType: a.contentType ?? 'application/octet-stream',
      size: a.size ?? 0,
    }));
  }

  async getThread(threadId: string): Promise<ProviderThread> {
    const data = await this.api<{ value: GraphMessage[] }>(
      `/messages?$select=id,conversationId,subject,from,toRecipients,ccRecipients,receivedDateTime,bodyPreview,isRead,hasAttachments,body&$filter=${encodeURIComponent(`conversationId eq '${threadId.replaceAll("'", "''")}'`)}&$orderby=receivedDateTime asc`,
    );
    const messages = data.value.map((m) => toFullMessage(m, []));
    return { threadId, subject: messages[0]?.subject ?? '', messages };
  }

  // ---- write operations ----

  private send<T>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
    return this.api<T>(pathAndQuery, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async createDraft(input: ComposeInput): Promise<ProviderDraft> {
    const msg = await this.send<GraphMessage>('POST', '/messages', composeToGraph(input));
    return { draftId: msg.id, messageId: msg.id };
  }

  async createReplyDraft(input: ReplyDraftInput): Promise<ProviderDraft> {
    const action = input.replyAll ? 'createReplyAll' : 'createReply';
    // Graph derives recipients, subject, and threading from the original.
    const draft = await this.send<GraphMessage>(
      'POST',
      `/messages/${encodeURIComponent(input.originalMessageId)}/${action}`,
      { comment: input.bodyText },
    );
    return { draftId: draft.id, messageId: draft.id };
  }

  async sendDraft(draftId: string): Promise<{ messageId: string }> {
    await this.send<void>('POST', `/messages/${encodeURIComponent(draftId)}/send`);
    return { messageId: draftId };
  }

  async sendEmail(input: ComposeInput): Promise<{ messageId: string }> {
    await this.send<void>('POST', '/sendMail', { message: composeToGraph(input), saveToSentItems: true });
    return { messageId: 'sent' }; // Graph sendMail returns 202 with no body
  }

  async setRead(messageId: string, read: boolean): Promise<void> {
    await this.send<void>('PATCH', `/messages/${encodeURIComponent(messageId)}`, { isRead: read });
  }

  async archive(messageId: string): Promise<void> {
    await this.send<GraphMessage>('POST', `/messages/${encodeURIComponent(messageId)}/move`, {
      destinationId: 'archive',
    });
  }

  async trash(messageId: string): Promise<void> {
    await this.send<GraphMessage>('POST', `/messages/${encodeURIComponent(messageId)}/move`, {
      destinationId: 'deleteditems',
    });
  }
}

function composeToGraph(input: ComposeInput) {
  return {
    subject: input.subject,
    body: { contentType: 'Text', content: input.bodyText },
    toRecipients: input.to.map((a) => ({ emailAddress: { address: a } })),
    ...(input.cc?.length ? { ccRecipients: input.cc.map((a) => ({ emailAddress: { address: a } })) } : {}),
  };
}

function toAddress(r: GraphRecipient | undefined): EmailAddress | null {
  if (!r?.emailAddress?.address) return null;
  return { name: r.emailAddress.name ?? null, address: r.emailAddress.address };
}

function toAddresses(rs: GraphRecipient[] | undefined): EmailAddress[] {
  return (rs ?? []).map(toAddress).filter((a): a is EmailAddress => a !== null);
}

function toSummary(msg: GraphMessage): ProviderMessageSummary {
  return {
    messageId: msg.id,
    threadId: msg.conversationId ?? msg.id,
    from: toAddress(msg.from),
    to: toAddresses(msg.toRecipients),
    subject: msg.subject ?? '',
    receivedAt: msg.receivedDateTime ?? '',
    snippet: msg.bodyPreview ?? '',
    unread: msg.isRead === false,
    hasAttachments: msg.hasAttachments ?? false,
  };
}

function toFullMessage(msg: GraphMessage, attachments: AttachmentMeta[]): ProviderMessage {
  const isHtml = msg.body?.contentType?.toLowerCase() === 'html';
  return {
    ...toSummary(msg),
    cc: toAddresses(msg.ccRecipients),
    bodyText: isHtml ? null : (msg.body?.content ?? null),
    bodyHtml: isHtml ? (msg.body?.content ?? null) : null,
    attachments,
  };
}
