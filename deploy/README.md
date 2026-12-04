# Deployment

The server runs from a git checkout at `/opt/multi-account-mcp/app`, built on the
server and started by systemd. Caddy sits in front for TLS.

| Path | Purpose |
|---|---|
| `/opt/multi-account-mcp/app` | Application checkout, owned by the `mamcp` user |
| `/opt/multi-account-mcp/data` | SQLite database (`multi-account-mcp.db`) |
| `/etc/multi-account-mcp/env` | Configuration and secrets (`ENCRYPTION_KEY`, `SESSION_SECRET`) |
| `/etc/systemd/system/multi-account-mcp.service` | systemd unit (copied from `deploy/multi-account-mcp.service`) |

## One-time server provisioning

Target: a fresh Ubuntu LTS VPS (1 vCPU, 1 to 2 GB RAM) with a domain A record
pointed at it.

```bash
ssh root@your-server
curl -fsSL https://raw.githubusercontent.com/brianbrackeen/multi-account-mcp/main/deploy/install.sh -o install.sh
bash install.sh mcp.example.com
```

The provisioner installs system updates, build tools, Node.js and Caddy
(automatic HTTPS), enables a firewall that allows only 22, 80 and 443,
creates the `mamcp` service user and `/opt/multi-account-mcp`, writes
`/etc/multi-account-mcp/env` with a generated `ENCRYPTION_KEY` and `SESSION_SECRET`
(**back this file up**), installs and enables the systemd unit, and writes
the Caddy site for your domain. It does not install the application code.
The unit stays inactive until `/opt/multi-account-mcp/app/dist/server.js` exists.

## Install the application

As root on the server:

```bash
sudo -H -u mamcp git clone https://github.com/brianbrackeen/multi-account-mcp.git /opt/multi-account-mcp/app
cd /opt/multi-account-mcp/app
sudo -H -u mamcp npm ci
sudo -H -u mamcp npm run build
systemctl start multi-account-mcp
curl -s http://127.0.0.1:8080/health
```

`npm ci` compiles two native modules (`argon2`, `better-sqlite3`) if no
prebuilt binary matches; the provisioner installs the build tools they need.
Database migrations run automatically when the service starts.

Then open `https://<your-domain>` to complete owner setup.

To change configuration, edit `/etc/multi-account-mcp/env` (see `.env.example` for
every variable) and run `systemctl restart multi-account-mcp`.

## Updating

Take a backup first (see below), then:

```bash
cd /opt/multi-account-mcp/app
sudo -H -u mamcp git pull --ff-only
sudo -H -u mamcp npm ci
sudo -H -u mamcp npm run build
systemctl restart multi-account-mcp
curl -s http://127.0.0.1:8080/health
```

To roll back code, check out the previous commit or tag
(`sudo -H -u mamcp git checkout <ref>`), run `npm ci` and `npm run build`
again, and restart. Migrations only move forward; if a release changed the
database in a way the older code cannot read, restore the backup taken
before the update.

## Critical: back up your encryption key

`/etc/multi-account-mcp/env` holds the key encrypting OAuth credentials and TOTP
secrets. **A database backup without it is useless; losing it makes stored
credentials unrecoverable.** Store a copy in your password manager.

## Backups

`deploy/backup.sh` writes an encrypted archive of the database and the env
file and keeps the 30 most recent archives:

```bash
install -m 600 /dev/null /root/.backup-pass && openssl rand -base64 32 > /root/.backup-pass
# crontab -e:
0 3 * * * bash /opt/multi-account-mcp/app/deploy/backup.sh /var/backups/multi-account-mcp /root/.backup-pass
```

### Restore

```bash
gpg --batch --passphrase-file /root/.backup-pass -d backup.tar.gz.gpg | tar -xz
systemctl stop multi-account-mcp
rm -f /opt/multi-account-mcp/data/multi-account-mcp.db-wal /opt/multi-account-mcp/data/multi-account-mcp.db-shm
cp multi-account-mcp.db /opt/multi-account-mcp/data/multi-account-mcp.db
cp env /etc/multi-account-mcp/env
chown mamcp:mamcp /opt/multi-account-mcp/data/multi-account-mcp.db
systemctl start multi-account-mcp
rm -f multi-account-mcp.db env
```

The `rm -f` of the `-wal` and `-shm` files matters: without it SQLite replays
the old write-ahead log over the restored database and you silently keep the
data you were trying to roll back. The last line removes the decrypted copies,
which contain your secrets.

Test the restore path before you need it.

## Enabling ChatGPT (OAuth)

Opt-in: add `OAUTH_ENABLED=true` to `/etc/multi-account-mcp/env` and restart. The
schema migration for it runs automatically on startup and only adds tables
and columns. Backup, rollback and the test checklist are in
[docs/CHATGPT-OAUTH.md](../docs/CHATGPT-OAUTH.md).

## Operations

- Logs: `journalctl -u multi-account-mcp -f`
- Health: `curl -s localhost:8080/health`
- The app binds to `127.0.0.1` only; Caddy is the sole public entry point.
- Firewall: 22/80/443 only (ufw, enabled by the provisioner).

## Moving from an older install

Earlier private builds used the name `mailrun-mcp`. To move one to this
layout, stop the old service, copy its database file to
`/opt/multi-account-mcp/data/multi-account-mcp.db`, copy its env file to
`/etc/multi-account-mcp/env`, and start the new service. The session cookie
name changed, so you will need to sign in to the admin UI again. Existing
client tokens, connected accounts and authenticator codes keep working.
