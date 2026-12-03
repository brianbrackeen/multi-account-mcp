import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTargetError, InvalidTokenError, ServerError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ClientResolver } from './client-metadata.js';
import { isAcceptedResource, resourceUrl } from './urls.js';
import * as oauth from './service.js';

// Adapter so the MCP SDK's maintained token and revocation handlers (request
// parsing, PKCE S256 verification, RFC-shaped errors, rate limiting) run on
// top of our grant store. Authorization (login + TOTP + consent) is ours — see
// routes.ts — because it must emit RFC 9207 `iss` and use the owner session.
export class GatewayOAuthProvider implements OAuthServerProvider {
  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly resolver: ClientResolver,
  ) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return { getClient: (clientId: string) => this.resolver.resolve(clientId) };
  }

  authorize(_client: OAuthClientInformationFull, _params: AuthorizationParams, _res: Response): Promise<void> {
    // Never mounted: the SDK authorize handler is replaced by routes.ts.
    return Promise.reject(new ServerError('authorize is handled by the consent flow'));
  }

  private canonicalResource(resource: URL | undefined): string | undefined {
    if (resource === undefined) return undefined;
    if (!isAcceptedResource(this.config, resource.href)) throw new InvalidTargetError('Unknown resource');
    return resourceUrl(this.config);
  }

  challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return Promise.resolve().then(() => oauth.challengeForCode(this.db, client.client_id, code));
  }

  exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    return Promise.resolve().then(() =>
      oauth.exchangeCode(this.db, {
        oauthClientId: client.client_id,
        code,
        redirectUri,
        resource: this.canonicalResource(resource),
      }),
    );
  }

  exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    return Promise.resolve().then(() =>
      oauth.exchangeRefreshToken(this.db, {
        oauthClientId: client.client_id,
        refreshToken,
        scopes,
        resource: this.canonicalResource(resource),
      }),
    );
  }

  verifyAccessToken(token: string): Promise<AuthInfo> {
    const principal = oauth.authenticateAccessToken(this.db, token, resourceUrl(this.config));
    if (!principal) return Promise.reject(new InvalidTokenError('Invalid access token'));
    return Promise.resolve({ token, clientId: String(principal.id), scopes: principal.permissions });
  }

  revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    oauth.revokeToken(this.db, client.client_id, request.token);
    return Promise.resolve();
  }
}
