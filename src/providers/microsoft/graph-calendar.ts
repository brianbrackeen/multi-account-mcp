import {
  ProviderError,
  type BusyInterval,
  type CalendarEventInput,
  type CalendarProvider,
  type CalendarSearchParams,
  type FetchLike,
  type ProviderEvent,
} from '../types.js';

const BASE = 'https://graph.microsoft.com/v1.0/me';

type TokenProvider = () => Promise<string>;

interface GraphEvent {
  id: string;
  subject?: string;
  isAllDay?: boolean;
  isCancelled?: boolean;
  showAs?: string; // free | tentative | busy | oof | workingElsewhere
  location?: { displayName?: string };
  bodyPreview?: string;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  organizer?: { emailAddress?: { address?: string } };
  attendees?: { emailAddress?: { address?: string; name?: string }; status?: { response?: string } }[];
}

export class MicrosoftCalendarProvider implements CalendarProvider {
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
        headers: {
          authorization: `Bearer ${accessToken}`,
          // Graph returns event times in UTC when asked.
          Prefer: 'outlook.timezone="UTC"',
          ...(init?.headers ?? {}),
        },
      });
    } catch {
      throw new ProviderError('Could not reach Microsoft Graph', 'network');
    }
    if (res.status === 401) throw new ProviderError('Graph rejected the access token', 'reconnect_required', 401);
    if (res.status === 403) throw new ProviderError('Graph calendar permission denied', 'auth', 403);
    if (res.status === 404) throw new ProviderError('Not found', 'not_found', 404);
    if (res.status === 429) throw new ProviderError('Graph rate limit hit', 'rate_limit', 429);
    if (!res.ok) throw new ProviderError(`Graph API error (${res.status})`, 'provider', res.status);
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async listEvents(params: CalendarSearchParams): Promise<ProviderEvent[]> {
    const query = new URLSearchParams({
      startDateTime: params.fromDate,
      endDateTime: params.toDate,
      $top: String(params.limit),
      $orderby: 'start/dateTime',
      $select: 'id,subject,isAllDay,isCancelled,showAs,location,bodyPreview,start,end,organizer,attendees',
    });
    const data = await this.api<{ value: GraphEvent[] }>(`/calendarView?${query.toString()}`);
    let events = data.value.map(toEvent);
    if (params.query) {
      const needle = params.query.toLowerCase();
      events = events.filter(
        (e) => e.title.toLowerCase().includes(needle) || (e.location ?? '').toLowerCase().includes(needle),
      );
    }
    return events;
  }

  async createEvent(input: CalendarEventInput): Promise<{ eventId: string }> {
    const body = {
      subject: input.title,
      isAllDay: Boolean(input.allDay),
      ...(input.location ? { location: { displayName: input.location } } : {}),
      ...(input.description ? { body: { contentType: 'Text', content: input.description } } : {}),
      start: { dateTime: input.allDay ? `${input.start}T00:00:00` : input.start, timeZone: 'UTC' },
      end: { dateTime: input.allDay ? `${input.end}T00:00:00` : input.end, timeZone: 'UTC' },
      ...(input.attendees?.length
        ? { attendees: input.attendees.map((a) => ({ emailAddress: { address: a }, type: 'required' })) }
        : {}),
    };
    const created = await this.api<GraphEvent>('/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { eventId: created.id };
  }

  // Busy intervals derived from the calendar view: any non-cancelled event
  // not marked "free" blocks the slot.
  async freeBusy(fromIso: string, toIso: string): Promise<BusyInterval[]> {
    const events = await this.listEvents({ fromDate: fromIso, toDate: toIso, limit: 250 });
    return events
      .filter((e) => e.status !== 'cancelled' && e.status !== 'free' && !e.allDay)
      .map((e) => ({ start: e.start, end: e.end }));
  }
}

function toEvent(e: GraphEvent): ProviderEvent {
  const normalize = (dt?: string) => {
    if (!dt) return '';
    // Graph returns "2026-08-24T15:00:00.0000000"; treat as UTC per Prefer header.
    return dt.includes('Z') ? dt : `${dt.replace(/\.\d+$/, '')}Z`;
  };
  return {
    eventId: e.id,
    title: e.subject ?? '(no title)',
    start: e.isAllDay ? (e.start?.dateTime?.slice(0, 10) ?? '') : normalize(e.start?.dateTime),
    end: e.isAllDay ? (e.end?.dateTime?.slice(0, 10) ?? '') : normalize(e.end?.dateTime),
    allDay: Boolean(e.isAllDay),
    location: e.location?.displayName ?? null,
    organizer: e.organizer?.emailAddress?.address ?? null,
    attendees: (e.attendees ?? [])
      .filter((a) => a.emailAddress?.address)
      .map((a) => ({
        address: a.emailAddress!.address!,
        name: a.emailAddress?.name ?? null,
        response: a.status?.response ?? null,
      })),
    status: e.isCancelled ? 'cancelled' : (e.showAs ?? null),
    description: e.bodyPreview ?? null,
  };
}
