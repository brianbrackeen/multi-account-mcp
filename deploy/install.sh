#!/usr/bin/env bash
# Multi-Account MCP — server provisioner.
#
# Run as root on a fresh Ubuntu LTS VPS:
#   bash install.sh mcp.example.com
#
# This prepares the box (packages, firewall, Node, Caddy, service user,
# environment file, systemd unit) but does not install the application
# code. It prints the remaining manual steps (clone, build, start) at the
# end. Idempotent where practical.
set -euo pipefail

DOMAIN="${1:-}"
BASE=/opt/multi-account-mcp
ENV_FILE=/etc/multi-account-mcp/env

if [[ -z "$DOMAIN" ]]; then
  echo "Usage: bash install.sh <your-domain>" >&2
  exit 1
fi
if [[ $EUID -ne 0 ]]; then
  echo "Run as root." >&2
  exit 1
fi

echo "==> System updates"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get upgrade -y -qq

echo "==> Base packages"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl git ufw ca-certificates gnupg openssl build-essential python3 sqlite3

echo "==> Firewall (SSH, 80, 443 only)"
# Allow the port sshd really listens on, so enabling the firewall cannot lock
# you out of a server that runs SSH on a non-default port.
SSH_PORT="$(sshd -T 2>/dev/null | awk '/^port /{print $2; exit}' || true)"
ufw allow "${SSH_PORT:-22}/tcp" >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null

echo "==> Node.js LTS"
if ! command -v node >/dev/null || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_lts.x | bash - >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs
fi
node -v

echo "==> Caddy"
if ! command -v caddy >/dev/null; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq caddy
fi

echo "==> Service user and directory layout"
# The mamcp user owns the application checkout and runs the service. It
# has no login shell; build commands run through `sudo -H -u mamcp`.
id -u mamcp &>/dev/null || useradd --system --create-home --home-dir "$BASE" --shell /usr/sbin/nologin mamcp
mkdir -p "$BASE/data" /etc/multi-account-mcp
chown -R mamcp:mamcp "$BASE"
chmod 750 "$BASE/data"

echo "==> Environment file"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
APP_URL=https://$DOMAIN
PORT=8080
DATA_DIR=$BASE/data
ENCRYPTION_KEY=$(openssl rand -base64 32)
SESSION_SECRET=$(openssl rand -base64 32)
NODE_ENV=production
LOG_LEVEL=info
EOF
  chmod 640 "$ENV_FILE"
  chown root:mamcp "$ENV_FILE"
  echo "    Wrote $ENV_FILE (contains generated secrets — BACK IT UP)"
else
  echo "    $ENV_FILE already exists, leaving it untouched"
  if ! grep -qx "APP_URL=https://$DOMAIN" "$ENV_FILE"; then
    echo "    WARNING: APP_URL in $ENV_FILE does not match https://$DOMAIN." >&2
    echo "    Update it by hand, or sign-in and OAuth redirects will break." >&2
  fi
fi

echo "==> systemd service"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -f "$SCRIPT_DIR/multi-account-mcp.service" ]]; then
  cp "$SCRIPT_DIR/multi-account-mcp.service" /etc/systemd/system/multi-account-mcp.service
else
  curl -fsSL https://raw.githubusercontent.com/brianbrackeen/multi-account-mcp/main/deploy/multi-account-mcp.service \
    -o /etc/systemd/system/multi-account-mcp.service
fi
systemctl daemon-reload
systemctl enable multi-account-mcp >/dev/null
# The unit's ConditionPathExists keeps it inactive until the first build.

echo "==> Caddy site"
cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode gzip

	header {
		Strict-Transport-Security "max-age=31536000; includeSubDomains"
		X-Content-Type-Options "nosniff"
		X-Frame-Options "DENY"
		Referrer-Policy "same-origin"
		-Server
	}

	reverse_proxy 127.0.0.1:8080
}
EOF
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1
systemctl enable caddy >/dev/null 2>&1
systemctl reload-or-restart caddy

cat <<EOF

============================================================
Provisioning complete. Next, install and start the app
(as root):

  sudo -H -u mamcp git clone https://github.com/brianbrackeen/multi-account-mcp.git $BASE/app
  cd $BASE/app
  sudo -H -u mamcp npm ci
  sudo -H -u mamcp npm run build
  systemctl start multi-account-mcp
  curl -s http://127.0.0.1:8080/health

Then open https://$DOMAIN to complete owner setup.

$ENV_FILE holds the generated ENCRYPTION_KEY and
SESSION_SECRET. Back it up now (for example in your
password manager). Without it, stored credentials and
database backups cannot be decrypted.

To update later:

  cd $BASE/app
  sudo -H -u mamcp git pull --ff-only
  sudo -H -u mamcp npm ci
  sudo -H -u mamcp npm run build
  systemctl restart multi-account-mcp
============================================================
EOF
