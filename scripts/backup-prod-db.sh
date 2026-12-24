#!/usr/bin/env bash
# Full PostgreSQL backup. Supply DATABASE_URL explicitly, e.g. via vercel env run.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKUPS_DIR="${REPO_ROOT}/backups"
TIMESTAMP=$(date -u +%Y%m%d_%H%M%SZ)
cd "$REPO_ROOT"

: "${DATABASE_URL:?Set DATABASE_URL explicitly for the intended database}"
: "${BACKUP_PASSPHRASE_FILE:?Provide a private passphrase file outside the repository}"
[[ -f "$BACKUP_PASSPHRASE_FILE" && -s "$BACKUP_PASSPHRASE_FILE" && -r "$BACKUP_PASSPHRASE_FILE" ]] ||
  { echo 'Missing or unreadable backup passphrase file.' >&2; exit 1; }
for tool in pg_dump pg_restore gpg shasum node; do
  command -v "$tool" >/dev/null || { echo "Missing $tool" >&2; exit 1; }
done

if [[ "${NON_INTERACTIVE:-0}" != 1 ]]; then
  read -r -p "Back up the entire database specified by DATABASE_URL? (yes/no) " confirm
  [[ "$confirm" == yes ]] || exit 1
fi

mkdir -p "$BACKUPS_DIR"
WORK_DIR=$(mktemp -d "$BACKUPS_DIR/.backup-XXXXXXXX")
trap 'rm -rf -- "$WORK_DIR"' EXIT
NAME="prod_backup_${TIMESTAMP}.dump.gpg"
GPG=(gpg --homedir "$WORK_DIR" --batch --no-symkey-cache --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE")

# Pass credentials through libpq's environment, never through command arguments.
# Dump into the encryption stream so no plaintext archive lands on disk.
dump_database() {
  node <<'NODE'
const { spawnSync } = require('node:child_process')
let url
try { url = new URL(process.env.DATABASE_URL) } catch { throw Error('Invalid database URL') }
if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || url.pathname.length < 2)
  throw Error('Expected a PostgreSQL URL with host, user and database')
const ssl = url.searchParams.get('sslmode') || 'require'
if (!['require', 'verify-ca', 'verify-full'].includes(ssl)) throw Error('TLS required for production backup')
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, PGHOST: url.hostname, PGPORT: url.port || '5432',
  PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
  PGDATABASE: decodeURIComponent(url.pathname.slice(1)), PGSSLMODE: ssl, PGCONNECT_TIMEOUT: '20',
  PGOPTIONS: '-c default_transaction_read_only=on', PGAPPNAME: 'scan2ship-backup'
}
const args = ['--no-password', '--format=custom', '--lock-wait-timeout=20s']
if (process.env.BACKUP_SNAPSHOT) args.push('--snapshot', process.env.BACKUP_SNAPSHOT)
const result = spawnSync('pg_dump', args, { env, stdio: ['ignore', 'inherit', 'inherit'] })
process.exitCode = result.status ?? 1
NODE
}

echo 'Creating encrypted PostgreSQL backup…'
dump_database | "${GPG[@]}" --symmetric --cipher-algo AES256 --compress-algo none --output "$WORK_DIR/$NAME"
# pg_restore --list can stop reading early. Drain the stream to check all encrypted bytes.
"${GPG[@]}" --decrypt "$WORK_DIR/$NAME" | { pg_restore --list >/dev/null && cat >/dev/null; }
(cd "$WORK_DIR" && shasum -a 256 "$NAME" > "$NAME.sha256")
# Publish only complete backups and never replace an existing file.
ln "$WORK_DIR/$NAME" "$BACKUPS_DIR/$NAME"
ln "$WORK_DIR/$NAME.sha256" "$BACKUPS_DIR/$NAME.sha256"
echo "Backup completed: $BACKUPS_DIR/$NAME"
