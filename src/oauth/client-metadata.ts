import { z } from 'zod';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '../providers/types.js';
import type { Logger } from '../logger.js';

// Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document):
// the client_id IS an https URL serving the client's metadata. We only ever
// fetch client_ids on the owner-configured allowlist, so this is not an open
// fetcher (no SSRF surface) and there is no dynamic registration.

const MAX_DOC_BYTES = 16 * 1024;
const CACHE_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5_000;
// If a refetch fails, keep using the last good document this long, and don't
// retry a failing fetch more often than FAILURE_BACKOFF_MS.
const STALE_GRACE_MS = 24 * 60 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 1000;

const docSchema = z.object({
  client_id: z.string(),
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string()).min(1),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

export interface ResolvedClient extends OAuthClientInformationFull {
  client_name?: string;
}

export interface ClientResolver {
  resolve(clientId: string): Promise<ResolvedClient | undefined>;
}

export function createClientResolver(opts: {
  allowedClientIds: string[];
  fetchFn: FetchLike;
  log: Logger;
}): ClientResolver {
  const cache = new Map<string, { client: ResolvedClient; fetchedAt: number }>();
  const failedAt = new Map<string, number>();

  async function fetchDoc(clientId: string): Promise<ResolvedClient | undefined> {
    let res: Response;
    try {
      res = await opts.fetchFn(clientId, {
        headers: { accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      opts.log.warn({ clientId }, 'oauth client metadata fetch failed');
      return undefined;
    }
    if (res.status !== 200) {
      opts.log.warn({ clientId, status: res.status }, 'oauth client metadata fetch returned non-200');
      return undefined;
    }
    if (Number(res.headers.get('content-length') ?? 0) > MAX_DOC_BYTES) return undefined;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_DOC_BYTES) return undefined;
    const text = buf.toString('utf8');
    let parsed: z.infer<typeof docSchema>;
    try {
      parsed = docSchema.parse(JSON.parse(text));
    } catch {
      opts.log.warn({ clientId }, 'oauth client metadata document is invalid');
      return undefined;
    }
    // The document must describe itself, and must support the code flow.
    if (parsed.client_id !== clientId) return undefined;
    if (parsed.grant_types && !parsed.grant_types.includes('authorization_code')) return undefined;
    if (parsed.response_types && !parsed.response_types.includes('code')) return undefined;
    const redirectUris = parsed.redirect_uris.filter((u) => {
      try {
        const url = new URL(u);
        return url.protocol === 'https:' && !url.hash;
      } catch {
        return false;
      }
    });
    if (redirectUris.length === 0) return undefined;
    return {
      client_id: clientId,
      redirect_uris: redirectUris,
      // Public client: PKCE + exact redirect + owner consent, no client secret.
      token_endpoint_auth_method: 'none',
      ...(parsed.client_name ? { client_name: parsed.client_name } : {}),
    };
  }

  return {
    async resolve(clientId: string) {
      if (!opts.allowedClientIds.includes(clientId)) return undefined;
      const now = Date.now();
      const hit = cache.get(clientId);
      if (hit && now - hit.fetchedAt < CACHE_TTL_MS) return hit.client;
      const stale = hit && now - hit.fetchedAt < STALE_GRACE_MS ? hit.client : undefined;
      if (now - (failedAt.get(clientId) ?? 0) < FAILURE_BACKOFF_MS) return stale;
      const client = await fetchDoc(clientId);
      if (client) {
        cache.set(clientId, { client, fetchedAt: now });
        failedAt.delete(clientId);
        return client;
      }
      failedAt.set(clientId, now);
      return stale;
    },
  };
}
