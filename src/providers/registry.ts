import type { Db } from '../db/index.js';
import type { CalendarProvider, FetchLike, MailProvider } from './types.js';
import { GoogleMailProvider, type GmailForbiddenReporter } from './google/gmail.js';
import { MicrosoftMailProvider } from './microsoft/graph-mail.js';
import { GoogleCalendarProvider } from './google/calendar.js';
import { MicrosoftCalendarProvider } from './microsoft/graph-calendar.js';
import { getValidAccessToken, type ConnectionRow } from './tokens.js';
import { ProviderError } from './types.js';

export function mailProviderFor(
  db: Db,
  key: Buffer,
  fetchFn: FetchLike,
  conn: ConnectionRow,
  gmailForbidden?: GmailForbiddenReporter,
): MailProvider {
  const token = () => getValidAccessToken(db, key, fetchFn, conn);
  switch (conn.provider) {
    case 'google':
      return new GoogleMailProvider(fetchFn, token, gmailForbidden);
    case 'microsoft':
      return new MicrosoftMailProvider(fetchFn, token);
    default:
      throw new ProviderError(`Unknown provider: ${conn.provider}`, 'provider');
  }
}

export function calendarProviderFor(
  db: Db,
  key: Buffer,
  fetchFn: FetchLike,
  conn: ConnectionRow,
): CalendarProvider {
  const token = () => getValidAccessToken(db, key, fetchFn, conn);
  switch (conn.provider) {
    case 'google':
      return new GoogleCalendarProvider(fetchFn, token);
    case 'microsoft':
      return new MicrosoftCalendarProvider(fetchFn, token);
    default:
      throw new ProviderError(`Unknown provider: ${conn.provider}`, 'provider');
  }
}
