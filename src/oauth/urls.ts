import type { Config } from '../config.js';

// This server is both the OAuth authorization server and the protected
// resource. The issuer is APP_URL exactly (no trailing slash): clients compare
// it byte-for-byte against the `iss` authorization response parameter.
export function issuerUrl(config: Config): string {
  return config.APP_URL;
}

// Canonical resource identifier (RFC 8707 / MCP): the MCP endpoint URL.
// Access tokens carry it as their audience.
export function resourceUrl(config: Config): string {
  return `${config.APP_URL}/mcp`;
}

// RFC 9728 path-insertion form for the /mcp resource.
export function protectedResourceMetadataUrl(config: Config): string {
  return `${config.APP_URL}/.well-known/oauth-protected-resource/mcp`;
}

// `resource` values accepted from clients. Both identify this single-resource
// server; anything else is rejected (invalid_target). Tokens always record
// the canonical form.
export function isAcceptedResource(config: Config, value: string): boolean {
  const v = value.replace(/\/+$/, '');
  return v === resourceUrl(config) || v === config.APP_URL;
}
