# Quickstart — zero to "search all my accounts" in ~45 minutes

Everything below is a one-time setup. After it, any MCP client you connect
(Claude Code, Codex, ChatGPT, others) can search, read, draft, and send
across all your accounts, plus calendars and Google Docs.

## 1. Provision the server (~10 min)

You need: a fresh Ubuntu LTS VPS (1 GB is plenty) and a domain/subdomain
(e.g. `mcp.yourdomain.com`) with an A record pointing at it.

```bash
ssh root@your-server
curl -fsSL https://raw.githubusercontent.com/brianbrackeen/multi-account-mcp/main/deploy/install.sh -o install.sh
bash install.sh mcp.yourdomain.com
```

The provisioner sets up the firewall, Node, Caddy (automatic HTTPS), the
`mamcp` service user, the systemd service, and `/etc/multi-account-mcp/env` with
generated encryption and session secrets. It does not install the code.
Do that next, still as root:

```bash
sudo -H -u mamcp git clone https://github.com/brianbrackeen/multi-account-mcp.git /opt/multi-account-mcp/app
cd /opt/multi-account-mcp/app
sudo -H -u mamcp npm ci
sudo -H -u mamcp npm run build
systemctl start multi-account-mcp
curl -s http://127.0.0.1:8080/health
```

When the health check answers, open `https://mcp.yourdomain.com`. Updating,
backups and restore are in [deploy/README.md](../deploy/README.md).

> **Back up `/etc/multi-account-mcp/env` into your password manager now.** It holds
> the key that encrypts everything; without it, backups are useless.

## 2. Owner setup (~3 min)

The site walks you through: create the owner account → scan the TOTP QR with
1Password/Authenticator → save your recovery codes. Done once, locked forever.

## 3. Google OAuth app (~10 min, once for all Google accounts)

Settings → Google OAuth has the full walkthrough with your exact redirect
URI. The two steps people miss:

- **Publish the consent screen to "In production"** (unverified is fine —
  you'll click through the warning when connecting). If it stays "Testing",
  Google kills your access every 7 days.
- Enable the **Gmail API** (+ **Calendar API** and **Drive API** if you want
  those services).

Microsoft 365/Outlook is analogous under Settings → Microsoft OAuth
(Entra app registration; ~10 min) — do it whenever you need those accounts.

## 4. Connect accounts (~2 min each)

Accounts → tick the access you want (start read-only if you like — you can
upgrade any account later by reconnecting with more boxes checked) →
Connect with Google → pick the account → click through the unverified-app
warning → give it an alias (`personal`, `work`, `side-business`, …).

Repeat per account. Workspace accounts may need the app allowed in
admin.google.com → Security → API controls.

## 5. Create an MCP connection (~1 min each)

MCP → Create a connection. Name it per client/device ("Claude Code laptop"),
pick permissions (send is off by default), optionally restrict which
accounts it sees. The next page shows the bearer token **once**, with
copy-paste setup:

```bash
# Claude Code (works in every project):
claude mcp add --transport http --scope user accounts https://mcp.yourdomain.com/mcp \
  --header "Authorization: Bearer mcp_..."
```

```toml
# Codex (~/.codex/config.toml):
[mcp_servers.accounts]
url = "https://mcp.yourdomain.com/mcp"
http_headers = { "Authorization" = "Bearer mcp_..." }
```

### ChatGPT

ChatGPT uses OAuth instead of a pasted token. Enable it and connect via
Plugins → Add → Create MCP App → OAuth. Follow the staged checklist in
[CHATGPT-OAUTH.md](CHATGPT-OAUTH.md).

## 6. Use it

Ask your MCP client things like:

- "List my email accounts."
- "Search all my accounts for unread email from today."
- "Search my work account for messages from Sam this week."
- "Find anything about the hosting contract." (mail + docs + events)
- "Find me a free hour Thursday across all my calendars."
- "Draft a reply to that message." (always from the right identity)
- "Give me my daily brief."

## Troubleshooting

- **Account shows "Needs reconnection"** — the provider invalidated the
  grant (password change, revocation, 6-month idle). Accounts → Reconnect.
- **Google keeps disconnecting weekly** — your consent screen is still in
  Testing; publish it to production (step 3).
- **Workspace account won't connect** — allow the app in the Workspace admin
  console (API controls).
- **Lost an MCP token** — revoke that connection and create a new one;
  tokens are never shown twice.
- Logs: `journalctl -u multi-account-mcp -f` · Health: `curl -s localhost:8080/health`
