import { ProviderError, type FetchLike } from '../types.js';

// Microsoft Entra OAuth (delegated permissions).
// User.Read backs the Graph /me identity fallback; the primary identity
// source is the id_token (openid/profile/email).
export const MICROSOFT_IDENTITY_SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'https://graph.microsoft.com/User.Read',
];

export const MICROSOFT_MAIL_SCOPES: Record<string, string[]> = {
  read: ['https://graph.microsoft.com/Mail.Read'],
  draft: ['https://graph.microsoft.com/Mail.ReadWrite'],
  modify: ['https://graph.microsoft.com/Mail.ReadWrite'],
  send: ['https://graph.microsoft.com/Mail.Send'],
};

export const MICROSOFT_CALENDAR_SCOPES: Record<string, string[]> = {
  read: ['https://graph.microsoft.com/Calendars.Read'],
  write: ['https://graph.microsoft.com/Calendars.ReadWrite'],
};

export function microsoftScopesForCapabilities(caps: {
  mail?: string[] | undefined;
  calendar?: string[] | undefined;
}): string[] {
  const scopes = new Set<string>(MICROSOFT_IDENTITY_SCOPES);
  for (const c of caps.mail ?? []) for (const s of MICROSOFT_MAIL_SCOPES[c] ?? []) scopes.add(s);
  for (const c of caps.calendar ?? []) for (const s of MICROSOFT_CALENDAR_SCOPES[c] ?? []) scopes.add(s);
  return [...scopes];
}

function tokenEndpoint(tenant: string): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
}

export function microsoftAuthUrl(opts: {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  tenant: string;
}): string {
  const params = new URLSearchParams({
    client_id: opts.clientId,
    redirect_uri: opts.redirectUri,
    response_type: 'code',
    response_mode: 'query',
    scope: opts.scopes.join(' '),
    state: opts.state,
    prompt: 'select_account',
  });
  return `https://login.microsoftonline.com/${encodeURIComponent(opts.tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
}

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
  idToken: string | null;
}

async function tokenRequest(fetchFn: FetchLike, tenant: string, body: URLSearchParams): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await fetchFn(tokenEndpoint(tenant), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
  } catch {
    throw new ProviderError('Could not reach Microsoft token endpoint', 'network');
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = String(data.error ?? 'unknown');
    if (err === 'invalid_grant' || err === 'interaction_required') {
      throw new ProviderError('Microsoft authorization is no longer valid', 'reconnect_required', res.status);
    }
    throw new ProviderError(`Microsoft token error: ${err}`, 'auth', res.status);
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
  opts: { clientId: string; clientSecret: string; redirectUri: string; code: string; tenant: string },
): Promise<TokenResponse> {
  return tokenRequest(
    fetchFn,
    opts.tenant,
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
  opts: { clientId: string; clientSecret: string; refreshToken: string; tenant?: string },
): Promise<TokenResponse> {
  return tokenRequest(
    fetchFn,
    opts.tenant ?? 'common',
    new URLSearchParams({
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: opts.refreshToken,
    }),
  );
}

export interface MicrosoftIdentity {
  id: string;
  email: string;
}

// Primary identity source: the id_token minted by the token endpoint. It
// arrived directly from Microsoft over TLS, so its claims are trusted here
// without signature verification. `oid` is the stable per-tenant user object
// id (falls back to `sub`); email prefers the email claim, then UPN.
export function identityFromIdToken(idToken: string): MicrosoftIdentity | null {
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const id = (claims.oid ?? claims.sub) as string | undefined;
    const email = (claims.email ?? claims.preferred_username ?? claims.upn) as string | undefined;
    if (typeof id !== 'string' || typeof email !== 'string' || !email.includes('@')) return null;
    return { id, email };
  } catch {
    return null;
  }
}

export async function fetchIdentity(fetchFn: FetchLike, accessToken: string): Promise<MicrosoftIdentity> {
  let res: Response;
  try {
    res = await fetchFn('https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new ProviderError('Could not reach Microsoft Graph', 'network');
  }
  if (!res.ok) throw new ProviderError(`Could not read Microsoft identity (Graph /me returned ${res.status})`, 'auth', res.status);
  const data = (await res.json()) as Record<string, unknown>;
  const email = (data.mail ?? data.userPrincipalName) as string | undefined;
  if (typeof data.id !== 'string' || !email) {
    throw new ProviderError('Microsoft identity response missing id/email', 'provider');
  }
  return { id: data.id, email };
}

// id_token first, Graph /me as fallback.
export async function resolveIdentity(
  fetchFn: FetchLike,
  tokens: { accessToken: string; idToken: string | null },
): Promise<MicrosoftIdentity> {
  if (tokens.idToken) {
    const fromToken = identityFromIdToken(tokens.idToken);
    if (fromToken) return fromToken;
  }
  return fetchIdentity(fetchFn, tokens.accessToken);
}
