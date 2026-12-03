import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// Single-owner installation: exactly one row is expected in `users` for now,
// but nothing structurally prevents additional local users later.
export const users = sqliteTable(
  'users',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    username: text('username').notNull(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    // AES-256-GCM encrypted, base64. Null until TOTP enrollment starts.
    totpSecretEnc: text('totp_secret_enc'),
    // Set when the owner has verified a TOTP code; MFA is not considered
    // enabled (and setup is not complete) until this is non-null.
    totpConfirmedAt: integer('totp_confirmed_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [uniqueIndex('users_username_idx').on(t.username)],
);

export const recoveryCodes = sqliteTable(
  'recovery_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id),
    // Hash only — the plaintext code is shown exactly once at generation.
    codeHash: text('code_hash').notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [index('recovery_codes_user_idx').on(t.userId)],
);

// Express session store (see auth/sessions.ts).
export const sessions = sqliteTable(
  'sessions',
  {
    sid: text('sid').primaryKey(),
    data: text('data').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [index('sessions_expires_idx').on(t.expiresAt)],
);

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

// One row per provider holding the owner-supplied OAuth app credentials
// (client ID/secret), encrypted at rest.
export const providerCredentials = sqliteTable('provider_credentials', {
  provider: text('provider').primaryKey(), // 'google' | 'microsoft' | 'dropbox'
  clientIdEnc: text('client_id_enc').notNull(),
  clientSecretEnc: text('client_secret_enc').notNull(),
  // Provider-specific extra config (e.g. Microsoft tenant), JSON.
  config: text('config'),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

// A connected account. Generalized beyond email: `services`
// is a JSON array of enabled services ('mail' | 'calendar' | 'drive').
export const connections = sqliteTable(
  'connections',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    uuid: text('uuid').notNull(),
    provider: text('provider').notNull(), // 'google' | 'microsoft'
    providerAccountId: text('provider_account_id').notNull(),
    alias: text('alias').notNull(),
    emailEnc: text('email_enc').notNull(),
    accessTokenEnc: text('access_token_enc').notNull(),
    refreshTokenEnc: text('refresh_token_enc'),
    tokenExpiresAt: integer('token_expires_at', { mode: 'timestamp' }),
    grantedScopes: text('granted_scopes').notNull().default(''),
    services: text('services').notNull().default('["mail"]'),
    // Mail capability level actually authorized: read < draft < modify < send.
    mailCapabilities: text('mail_capabilities').notNull().default('["read"]'),
    status: text('status').notNull().default('connected'), // connected | needs_reconnect | disconnected
    lastSuccessAt: integer('last_success_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
  },
  (t) => [
    uniqueIndex('connections_alias_idx').on(t.alias),
    uniqueIndex('connections_provider_account_idx').on(t.provider, t.providerAccountId),
  ],
);

// MCP client credentials: bearer token hash only, per-client
// permissions, optional connection allowlist (null = all connections).
// auth_type 'oauth' rows are OAuth grants (e.g. ChatGPT): same permission and
// allowlist model, but they authenticate only with OAuth access tokens, never
// with token_hash, and their allowlist is always an explicit array.
export const mcpClients = sqliteTable('mcp_clients', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  authType: text('auth_type').notNull().default('bearer'), // bearer | oauth
  oauthClientId: text('oauth_client_id'), // CIMD client_id URL for oauth grants
  permissions: text('permissions').notNull().default('[]'), // JSON array
  allowedConnectionIds: text('allowed_connection_ids'), // JSON array | null = all
  lastUsedAt: integer('last_used_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
  revokedAt: integer('revoked_at', { mode: 'timestamp' }),
});

// Single-use OAuth authorization codes. Hash only; the plaintext code goes to
// the client's redirect URI and nowhere else.
export const oauthCodes = sqliteTable(
  'oauth_codes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    codeHash: text('code_hash').notNull(),
    mcpClientId: integer('mcp_client_id')
      .notNull()
      .references(() => mcpClients.id),
    oauthClientId: text('oauth_client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    codeChallenge: text('code_challenge').notNull(),
    scope: text('scope').notNull(),
    resource: text('resource').notNull(),
    // Token family started by this code; a replayed code revokes it.
    familyId: text('family_id').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [uniqueIndex('oauth_codes_hash_idx').on(t.codeHash)],
);

// OAuth access and refresh tokens (opaque, hash only). Refresh tokens rotate:
// each use sets used_at and issues a successor in the same family; presenting
// a used refresh token again revokes the whole family.
export const oauthTokens = sqliteTable(
  'oauth_tokens',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    tokenHash: text('token_hash').notNull(),
    type: text('type').notNull(), // access | refresh
    mcpClientId: integer('mcp_client_id')
      .notNull()
      .references(() => mcpClients.id),
    oauthClientId: text('oauth_client_id').notNull(),
    familyId: text('family_id').notNull(),
    scope: text('scope').notNull(),
    resource: text('resource').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
    usedAt: integer('used_at', { mode: 'timestamp' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp' }),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [
    uniqueIndex('oauth_tokens_hash_idx').on(t.tokenHash),
    index('oauth_tokens_family_idx').on(t.familyId),
    index('oauth_tokens_client_idx').on(t.mcpClientId),
  ],
);

// Activity log: actions only, never content. 90-day retention.
export const activityLogs = sqliteTable(
  'activity_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    clientId: integer('client_id'),
    connectionId: integer('connection_id'),
    accountAlias: text('account_alias'),
    action: text('action').notNull(),
    status: text('status').notNull(), // success | error | denied
    resultCount: integer('result_count'),
    durationMs: integer('duration_ms'),
    errorCategory: text('error_category'),
    ip: text('ip'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [index('activity_logs_created_idx').on(t.createdAt)],
);

// Security events are separate from (future) activity logs.
// `meta` is JSON but must never contain content or secrets.
export const securityEvents = sqliteTable(
  'security_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type').notNull(),
    userId: integer('user_id'),
    ip: text('ip'),
    userAgent: text('user_agent'),
    meta: text('meta'),
    createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  },
  (t) => [index('security_events_created_idx').on(t.createdAt)],
);
