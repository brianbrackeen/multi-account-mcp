// Provider-agnostic mail model. MCP tools and the web UI only
// ever see these shapes; Gmail/Graph specifics stay inside provider modules.

export type FetchLike = typeof fetch;

export interface EmailAddress {
  name: string | null;
  address: string;
}

export interface MessageSummary {
  messageRef: string; // opaque
  threadRef: string;
  accountAlias: string;
  provider: string;
  from: EmailAddress | null;
  to: EmailAddress[];
  subject: string;
  receivedAt: string; // ISO
  snippet: string;
  unread: boolean;
  hasAttachments: boolean;
}

export interface AttachmentMeta {
  filename: string;
  contentType: string;
  size: number;
}

export interface NormalizedMessage extends MessageSummary {
  cc: EmailAddress[];
  bodyText: string | null;
  bodyHtml: string | null;
  attachments: AttachmentMeta[];
}

export interface NormalizedThread {
  threadRef: string;
  accountAlias: string;
  provider: string;
  subject: string;
  messages: NormalizedMessage[];
}

export interface MailSearchParams {
  query?: string | undefined;
  fromDate?: string | undefined; // YYYY-MM-DD
  toDate?: string | undefined;
  unread?: boolean | undefined;
  folder?: string | undefined;
  limit: number;
}

export interface DraftInput {
  to: string[];
  cc?: string[] | undefined;
  subject: string;
  bodyText: string;
}

export interface DraftResult {
  draftRef: string;
  messageRef: string;
  accountAlias: string;
}

export interface ComposeInput {
  to: string[];
  cc?: string[] | undefined;
  subject: string;
  bodyText: string;
}

export interface ReplyDraftInput {
  originalMessageId: string;
  bodyText: string;
  replyAll?: boolean | undefined;
}

export interface ProviderDraft {
  draftId: string;
  messageId: string;
}

// Implemented by GoogleMailProvider and MicrosoftMailProvider.
// Native provider IDs in/out; opaque refs are minted a layer above.
export interface MailProvider {
  search(params: MailSearchParams): Promise<ProviderMessageSummary[]>;
  getMessage(messageId: string): Promise<ProviderMessage>;
  getThread(threadId: string): Promise<ProviderThread>;

  createDraft(input: ComposeInput): Promise<ProviderDraft>;
  // The reply target is the provider message id — the caller (service layer)
  // derives it from the opaque ref, which pins the originating account.
  createReplyDraft(input: ReplyDraftInput): Promise<ProviderDraft>;
  sendDraft(draftId: string): Promise<{ messageId: string }>;
  sendEmail(input: ComposeInput): Promise<{ messageId: string }>;
  setRead(messageId: string, read: boolean): Promise<void>;
  archive(messageId: string): Promise<void>;
  trash(messageId: string): Promise<void>;
}

export interface ProviderMessageSummary {
  messageId: string;
  threadId: string;
  from: EmailAddress | null;
  to: EmailAddress[];
  subject: string;
  receivedAt: string;
  snippet: string;
  unread: boolean;
  hasAttachments: boolean;
}

export interface ProviderMessage extends ProviderMessageSummary {
  cc: EmailAddress[];
  bodyText: string | null;
  bodyHtml: string | null;
  attachments: AttachmentMeta[];
}

export interface ProviderThread {
  threadId: string;
  subject: string;
  messages: ProviderMessage[];
}

// ---- Calendar (normalized) ----

export interface ProviderEvent {
  eventId: string;
  title: string;
  start: string; // ISO 8601 (UTC for timed events; YYYY-MM-DD for all-day)
  end: string;
  allDay: boolean;
  location: string | null;
  organizer: string | null;
  attendees: { address: string; name: string | null; response: string | null }[];
  status: string | null; // confirmed | tentative | cancelled
  description: string | null;
}

export interface CalendarEventInput {
  title: string;
  start: string; // ISO datetime, or YYYY-MM-DD when allDay
  end: string;
  allDay?: boolean | undefined;
  location?: string | undefined;
  description?: string | undefined;
  attendees?: string[] | undefined; // email addresses
}

export interface BusyInterval {
  start: string; // ISO
  end: string;
}

export interface CalendarSearchParams {
  fromDate: string; // ISO datetime lower bound
  toDate: string; // ISO datetime upper bound
  query?: string | undefined;
  limit: number;
}

export interface CalendarProvider {
  listEvents(params: CalendarSearchParams): Promise<ProviderEvent[]>;
  createEvent(input: CalendarEventInput): Promise<{ eventId: string }>;
  freeBusy(fromIso: string, toIso: string): Promise<BusyInterval[]>;
}

export type ErrorCategory = 'auth' | 'reconnect_required' | 'rate_limit' | 'not_found' | 'provider' | 'network';

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly category: ErrorCategory,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
