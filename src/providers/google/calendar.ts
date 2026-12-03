import {
  ProviderError,
  type BusyInterval,
  type CalendarEventInput,
  type CalendarProvider,
  type CalendarSearchParams,
  type FetchLike,
  type ProviderEvent,
} from '../types.js';

const BASE = 'https://www.googleapis.com/calendar/v3';

type TokenProvider = () => Promise<string>;

interface GoogleEvent {
  id: string;
  summary?: string;
  status?: string;
  location?: string;
  description?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { email?: string };
  attendees?: { email?: string; displayName?: string; responseStatus?: string }[];
}

export class GoogleCalendarProvider implements CalendarProvider {
  constructor(
    private fetchFn: FetchLike,
    private token: TokenProvider,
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
      throw new ProviderError('Could not reach Google Calendar API', 'network');
    }
    if (res.status === 401) throw new ProviderError('Google Calendar rejected the access token', 'reconnect_required', 401);
    if (res.status === 403) throw new ProviderError('Google Calendar permission denied', 'auth', 403);
    if (res.status === 404) throw new ProviderError('Not found', 'not_found', 404);
    if (res.status === 429) throw new ProviderError('Google Calendar rate limit hit', 'rate_limit', 429);
    if (!res.ok) throw new ProviderError(`Google Calendar API error (${res.status})`, 'provider', res.status);
    return (await res.json()) as T;
  }

  async listEvents(params: CalendarSearchParams): Promise<ProviderEvent[]> {
    const query = new URLSearchParams({
      timeMin: params.fromDate,
      timeMax: params.toDate,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(params.limit),
    });
    if (params.query) query.set('q', params.query);
    const data = await this.api<{ items?: GoogleEvent[] }>(`/calendars/primary/events?${query.toString()}`);
    return (data.items ?? []).map(toEvent);
  }

  async createEvent(input: CalendarEventInput): Promise<{ eventId: string }> {
    const body = {
      summary: input.title,
      ...(input.location ? { location: input.location } : {}),
      ...(input.description ? { description: input.description } : {}),
      start: input.allDay ? { date: input.start } : { dateTime: input.start },
      end: input.allDay ? { date: input.end } : { dateTime: input.end },
      ...(input.attendees?.length ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
    };
    const created = await this.api<GoogleEvent>('/calendars/primary/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { eventId: created.id };
  }

  async freeBusy(fromIso: string, toIso: string): Promise<BusyInterval[]> {
    const data = await this.api<{ calendars?: Record<string, { busy?: { start: string; end: string }[] }> }>('/freeBusy', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeMin: fromIso, timeMax: toIso, items: [{ id: 'primary' }] }),
    });
    return data.calendars?.primary?.busy ?? [];
  }
}

function toEvent(e: GoogleEvent): ProviderEvent {
  const allDay = Boolean(e.start?.date);
  return {
    eventId: e.id,
    title: e.summary ?? '(no title)',
    start: e.start?.dateTime ?? e.start?.date ?? '',
    end: e.end?.dateTime ?? e.end?.date ?? '',
    allDay,
    location: e.location ?? null,
    organizer: e.organizer?.email ?? null,
    attendees: (e.attendees ?? [])
      .filter((a) => a.email)
      .map((a) => ({ address: a.email!, name: a.displayName ?? null, response: a.responseStatus ?? null })),
    status: e.status ?? null,
    description: e.description ?? null,
  };
}
