import { ProviderError, type FetchLike } from '../types.js';

// Mail capability ladder → Google OAuth scopes. Identity scopes
// are always requested so we can label the connection. Server-side per-client
// permissions gate what MCP clients may actually do regardless of scopes.
export const GOOGLE_IDENTITY_SCOPES = ['openid', 'email'];

export const GOOGLE_MAIL_SCOPES: Record<string, string[]> = {
  read: ['https://www.googleapis.com/auth/gmail.readonly'],
  draft: ['https://www.googleapis.com/auth/gmail.compose'],
  modify: ['https://www.googleapis.com/auth/gmail.modify'],
  send: ['https://www.googleapis.com/auth/gmail.send'],
};

export const GOOGLE_CALENDAR_SCOPES: Record<string, string[]> = {
  read: ['https://www.googleapis.com/auth/calendar.readonly'],
  write: ['https://www.googleapis.com/auth/calendar.events'],
};

export const GOOGLE_DRIVE_SCOPES: Record<string, string[]> = {
  read: ['https://www.googleapis.com/auth/drive.readonly'],
};

export function scopesForCapabilities(caps: {
  mail?: string[] | undefined;
  calendar?: string[] | undefined;
  drive?: string[] | undefined;
}): string[] {
  const scopes = new Set<string>(GOOGLE_IDENTITY_SCOPES);
  for (const c of caps.mail ?? []) for (const s of GOOGLE_MAIL_SCOPES[c] ?? []) scopes.add(s);
  for (const c of caps.calendar ?? []) for (const s of GOOGLE_CALENDAR_SCOPES[c] ?? []) scopes.add(s);
  for (const c of caps.drive ?? []) for (const s of GOOGLE_DRIVE_SCOPES[c] ?? []) scopes.add(s);
  return [...scopes];
}

export function googleAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    scope: opts.scopes.join(' '),
    state: opts.state,
    access_type: 'offline',
    prompt: 'consent', // guarantee a refresh token on every connect/reconnect
    include_granted_scopes: 'true', // incremental authorization
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
  idToken: string | null;
}

async function tokenRequest(fetchFn: FetchLike, body: URLSearchParams): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchFn('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch {
    throw new ProviderError('Could not reach Google token endpoint', 'network');
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = String(data.error ?? 'unknown');
    if (err === 'invalid_grant') {
      throw new ProviderError('Google authorization is no longer valid', 'reconnect_required', res.status);
    }
    throw new ProviderError(`Google token error: ${err}`, 'auth', res.status);
  }
  return {
    accessToken: String(data.access_token),
    refreshToken: typeof data.refresh_token === 'string' ? data.refresh_token : null,
    expiresIn: Number(data.expires_in ?? 3600),
    scope: String(data.scope ?? ''),
    idToken: typeof data.id_token === 'string' ? data.id_token : null,
  };
}

export function exchangeCode(
  fetchFn: FetchLike,
  opts: { clientId: string; clientSecret: string; redirectUri: string; code: string },
): Promise<TokenResponse> {
  return tokenRequest(
    fetchFn,
    new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      redirect_uri: opts.redirectUri,
      grant_type: 'authorization_code',
      code: opts.code,
    }),
  );
}

export function refreshAccessToken(
  fetchFn: FetchLike,
  opts: { clientId: string; clientSecret: string; refreshToken: string },
): Promise<TokenResponse> {
  return tokenRequest(
    fetchFn,
    new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: opts.refreshToken,
    }),
  );
}

export async function revokeToken(fetchFn: FetchLike, token: string): Promise<void> {
  try {
    await fetchFn(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: 'POST' });
  } catch {
    // Best effort (step 1 of disconnect); local deletion still proceeds.
  }
}

export interface GoogleIdentity {
  sub: string;
  email: string;
}

export async function fetchIdentity(fetchFn: FetchLike, accessToken: string): Promise<GoogleIdentity> {
  let res: Response;
  try {
    res = await fetchFn('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new ProviderError('Could not reach Google userinfo endpoint', 'network');
  }
  if (!res.ok) throw new ProviderError('Could not read Google identity', 'auth', res.status);
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.sub !== 'string' || typeof data.email !== 'string') {
    throw new ProviderError('Google identity response missing sub/email', 'provider');
  }
  return { sub: data.sub, email: data.email };
}
