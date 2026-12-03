# Connecting ChatGPT (OAuth)

ChatGPT cannot send a static `Authorization: Bearer mcp_…` header, so this
server includes a small OAuth 2.1 authorization server used **only between
ChatGPT and `/mcp`**. It does not touch the Google/Microsoft mailbox
connections or their provider scopes. Clients that can send a header (for
example Claude Code or Codex) keep using per-client bearer tokens.

Requirements implemented against OpenAI's current docs
(<https://developers.openai.com/plugins/build/auth>,
<https://developers.openai.com/plugins/deploy/connect-chatgpt>, checked
2026-09-30).

## How it works

| Piece | Implementation |
|---|---|
| Protected resource metadata (RFC 9728) | `GET /.well-known/oauth-protected-resource/mcp` (and the root form). `resource` = `https://<host>/mcp` |
| Authorization server metadata (RFC 8414) | `GET /.well-known/oauth-authorization-server`; issuer = `APP_URL` |
| Client registration | **Client ID Metadata Document (CIMD)**, allowlisted. ChatGPT's `client_id` is `https://chatgpt.com/oauth/client.json`; the server fetches that document (HTTPS, no redirects, ≤16 KB, 5 s timeout, cached 10 min) and uses its `redirect_uris`. There is **no** registration endpoint — only allowlisted client IDs exist. |
| Callback | Taken from ChatGPT's published document, currently `https://chatgpt.com/connector_platform_oauth_redirect`, matched exactly. Because we return the RFC 9207 `iss` parameter, ChatGPT uses this stable callback. |
| Client authentication | `none` (public client) + mandatory PKCE `S256` |
| Authorization | Existing owner login (password + TOTP, recent within 15 min) → CSRF-protected consent page showing the client, permissions and accounts → `302` with `code`, `state`, `iss` |
| Tokens | Opaque; SHA-256 hashes stored only. Code: 60 s, single use (reuse revokes everything it produced). Access token: 30 min, audience-bound to `/mcp`. Refresh token: rotated on every use, 30-day idle expiry, replay revokes the token family. All capped at the grant's expiry. |
| Revocation | `POST /oauth/revoke` (RFC 7009), or **Revoke** on the MCP Connections page (stops access *and* refresh immediately). |
| `/mcp` challenge | `401` + `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp", scope="mail.accounts.read mail.search mail.read"` |

**Authorization model.** Each approval creates a *grant*: a row in the same
`mcp_clients` table the bearer clients use, marked `auth_type = oauth`. So
the existing permission checks, account allowlist, expiry, revocation,
per-client rate limit (120 req/min) and content-free activity log all apply
to ChatGPT unchanged. Differences, all stricter:

- The account allowlist is always explicit — "all accounts" (`null`) is
  refused for OAuth grants, and newly connected accounts are never added.
- Consent pre-selects only `mail.accounts.read`, `mail.search`, `mail.read`.
  Grants do **not** inherit `DEFAULT_PERMISSIONS` (no `mail.draft`).
- Effective permissions = grant permissions ∩ token scope. The consent page
  only offers scopes the client requested.
- ChatGPT's `tools/list` only contains tools the grant may call (bearer
  clients still see all 19). Every call is still checked server-side.
- A grant row can never authenticate as a static bearer token.

Changing a grant later (MCP Connections → Edit, recent re-auth required):
removals apply immediately; additions apply at ChatGPT's next token refresh
(≤ 30 min). Afterwards use the app's **Refresh** in ChatGPT so it re-reads the
tool list.

## Configuration

Add to `/etc/multi-account-mcp/env` (placeholders shown; see `.env.example`):

```bash
APP_URL=https://<your-mcp-host>        # must be https; no trailing slash
OAUTH_ENABLED=true                     # default false: nothing is mounted
OAUTH_ALLOWED_CLIENT_IDS=https://chatgpt.com/oauth/client.json
```

`APP_URL` is the OAuth issuer and must match what ChatGPT sees byte-for-byte.
No new secrets are introduced; there is no client secret to store. Caddy
needs no changes (it already proxies every path).

## Database migration

`drizzle/0002_oauth.sql` runs automatically at startup. It is additive:

- new tables `oauth_codes`, `oauth_tokens`
- new columns `mcp_clients.auth_type` (default `'bearer'`, so all existing
  clients stay bearer clients) and `mcp_clients.oauth_client_id`

No existing data is rewritten.

## Backup and rollback

Before enabling OAuth or updating:

```bash
# as root, same as the nightly cron in deploy/README.md
bash /opt/multi-account-mcp/app/deploy/backup.sh /var/backups/multi-account-mcp /root/.backup-pass
```

Confirm the new `.gpg` file exists. It contains the database and the env file
(encryption key), so treat it as a secret.

Rollback, fastest first:

1. **Disable OAuth only:** set `OAUTH_ENABLED=false`, `systemctl restart
   multi-account-mcp`. All OAuth endpoints disappear and OAuth access tokens are
   refused at `/mcp`; bearer clients are unaffected.
2. **Revoke the grant:** MCP Connections → Revoke on the OAuth row.
3. **Code rollback:** check out the previous commit, rebuild and restart
   (see Updating in `deploy/README.md`). The migration is additive, so the
   previous version runs on the migrated database; OAuth rows are
   inert to it (their token hash is an unusable placeholder). Revoke OAuth
   grants first for tidiness.
4. **Database restore** (only if something went wrong with data): follow the
   Restore section of `deploy/README.md` with the backup taken above.

## Staged connection-test checklist

Run each stage in order and stop at the first failure.

**Stage 0 — decide the accounts.** Open Accounts in the admin UI and note
the aliases of the accounts ChatGPT should see. Everything else must stay
unticked at consent.

**Stage 1 — back up** (above).

**Stage 2 — run with OAuth off.** Install or update with `OAUTH_ENABLED`
unset. Check `curl -s https://<host>/health` and make one call from each
existing bearer-token client (e.g. "list my email accounts"). Confirm
Activity shows them.

**Stage 3 — enable OAuth.** Set the three variables, restart, then:

```bash
curl -s https://<host>/.well-known/oauth-protected-resource/mcp
curl -s https://<host>/.well-known/oauth-authorization-server
curl -si -X POST https://<host>/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | grep -i www-authenticate
curl -s https://chatgpt.com/oauth/client.json   # redirect_uris must list connector_platform_oauth_redirect
```

Expect `resource` = `https://<host>/mcp`, `issuer` = `https://<host>`,
`code_challenge_methods_supported` = `["S256"]`, and a `WWW-Authenticate`
header with `resource_metadata`. Repeat the bearer-client check.

**Stage 4 — create the app in ChatGPT.** Plugins → Add → Create MCP App.
Name: e.g. "Accounts". MCP server URL: `https://<host>/mcp`. Authentication:
**OAuth**. If advanced OAuth settings appear, leave registration automatic /
client ID and secret empty. ChatGPT discovers everything from metadata and
uses the CIMD client ID. OpenAI's documentation also mentions a Developer
mode setting; whether you need it depends on your ChatGPT account.

**Stage 5 — authorize.** ChatGPT opens `https://<host>/oauth/authorize…`.
Sign in with password + TOTP. On the consent page confirm that the client is
**ChatGPT** (`https://chatgpt.com/oauth/client.json`) and the return address
is `chatgpt.com`. Tick exactly the accounts from Stage 0, leave the
permissions at the three read defaults, choose an expiry (30/90/365 days —
OAuth grants always expire), then **Allow**. ChatGPT
should report the app as connected and list 6 tools: `list_email_accounts`,
`search_email`, `get_message`, `get_thread`, `search_all`, `daily_brief`.

**Stage 6 — verify in ChatGPT.**
- "List my email accounts" → exactly the aliases you ticked.
- "Search my <work alias> email for …" → results; open one message.
- Ask about an account you did not grant → "No connected account…".
- Ask it to draft or send an email → it has no tool for that.
- Admin UI: Activity shows calls under the grant's name; Security shows
  `oauth_grant_approved`.

**Stage 7 — refresh.** After more than 30 minutes, make another call. It
should work without re-login because the refresh token rotated.

**Stage 8 — revocation drill.** Revoke the grant on MCP Connections. The next
ChatGPT call must fail and ask to reconnect. Reconnect through Stage 5; the
consent page offers to revoke older grants for the same app.

## Troubleshooting

- **"This application is not allowed to connect"** — the `client_id` is not
  in `OAUTH_ALLOWED_CLIENT_IDS`, or `chatgpt.com/oauth/client.json` could not
  be fetched from the server (check outbound HTTPS; see `journalctl` for
  `oauth client metadata fetch`).
- **"The redirect address is not registered"** — ChatGPT used a callback not
  in its published document (e.g. a callback-ID-specific one). Check the
  document and ChatGPT's app settings.
- **Token errors after reconnecting** — revoked or replayed tokens are
  refused by design; reconnect from ChatGPT.
- OAuth security events (approve/deny, code or refresh replay, revocation)
  appear on the Security page and contain no token values.
