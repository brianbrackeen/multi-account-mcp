#!/usr/bin/env bash
# Nightly encrypted backup of the SQLite database + env file.
# Usage: bash backup.sh /path/to/backups <gpg-recipient-or-passphrase-file>
# Restore procedure: see deploy/README.md.
set -euo pipefail

DEST="${1:?Usage: backup.sh <dest-dir> <passphrase-file>}"
PASSFILE="${2:?Provide a passphrase file (chmod 600)}"
DATA_DIR="${DATA_DIR:-/opt/multi-account-mcp/data}"
ENV_FILE="${ENV_FILE:-/etc/multi-account-mcp/env}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$DEST"

# Consistent SQLite snapshot even while the app is running.
sqlite3 "$DATA_DIR/multi-account-mcp.db" ".backup '$TMP/multi-account-mcp.db'"
cp "$ENV_FILE" "$TMP/env"

tar -C "$TMP" -czf "$TMP/backup.tar.gz" multi-account-mcp.db env
gpg --batch --yes --symmetric --cipher-algo AES256 \
  --passphrase-file "$PASSFILE" \
  -o "$DEST/multi-account-mcp-$STAMP.tar.gz.gpg" "$TMP/backup.tar.gz"

# Keep 30 most recent backups.
ls -1t "$DEST"/multi-account-mcp-*.tar.gz.gpg | tail -n +31 | xargs -r rm --

echo "Backup written: $DEST/multi-account-mcp-$STAMP.tar.gz.gpg"
