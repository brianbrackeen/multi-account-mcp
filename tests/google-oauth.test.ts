import { describe, it, expect } from 'vitest';
import {
  googleAuthUrl,
  scopesForCapabilities,
  exchangeCode,
  refreshAccessToken,
} from '../src/providers/google/oauth.js';
import { ProviderError } from '../src/providers/types.js';

function fakeFetch(status: number, body: unknown): typeof fetch {
  return async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('google scopes', () => {
  it('maps capability ladder to least-privilege scopes', () => {
    const readOnly = scopesForCapabilities({ mail: ['read'] });
    expect(readOnly).toContain('https://www.googleapis.com/auth/gmail.readonly');
    expect(readOnly.join(' ')).not.toContain('gmail.send');
    expect(readOnly.join(' ')).not.toContain('mail.google.com');

    const full = scopesForCapabilities({ mail: ['read', 'draft', 'modify', 'send'], calendar: ['read', 'write'], drive: ['read'] });
    expect(full).toContain('https://www.googleapis.com/auth/gmail.send');
    expect(full).toContain('https://www.googleapis.com/auth/calendar.events');
    expect(full).toContain('https://www.googleapis.com/auth/drive.readonly');
  });
});

describe('google auth url', () => {
  it('includes offline access, consent prompt, incremental auth, and state', () => {
    const url = new URL(
      googleAuthUrl({ clientId: 'cid', redirectUri: 'https://x.test/oauth/google/callback', scopes: ['openid'], state: 'st4te' }),
    );
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
    expect(url.searchParams.get('state')).toBe('st4te');
    expect(url.searchParams.get('redirect_uri')).toBe('https://x.test/oauth/google/callback');
  });
});

describe('token exchange and refresh', () => {
  it('parses a token response', async () => {
    const res = await exchangeCode(
      fakeFetch(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3599, scope: 's1 s2' }),
      { clientId: 'c', clientSecret: 's', redirectUri: 'r', code: 'code' },
    );
    expect(res).toMatchObject({ accessToken: 'at', refreshToken: 'rt', scope: 's1 s2' });
  });

  it('classifies invalid_grant as reconnect_required', async () => {
    await expect(
      refreshAccessToken(fakeFetch(400, { error: 'invalid_grant' }), { clientId: 'c', clientSecret: 's', refreshToken: 'rt' }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.category === 'reconnect_required');
  });

  it('classifies other token errors as auth errors', async () => {
    await expect(
      refreshAccessToken(fakeFetch(401, { error: 'invalid_client' }), { clientId: 'c', clientSecret: 's', refreshToken: 'rt' }),
    ).rejects.toSatisfy((e: unknown) => e instanceof ProviderError && e.category === 'auth');
  });
});
