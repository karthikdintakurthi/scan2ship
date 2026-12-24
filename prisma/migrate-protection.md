# Database Migration Protection Guidelines

Use `npm run db:backup` to run the tracked `scripts/backup-prod-db.sh`. The Vercel production build runs `prisma migrate deploy` without a backup. Create and verify a backup before pushing to the production branch. The separate `db:migrate:safe` script is still unavailable.

## 🚨 CRITICAL RULES

### NEVER RUN THESE COMMANDS WITHOUT EXPLICIT PERMISSION:
- `npx prisma migrate reset --force`
- `npx prisma migrate reset` — also exposed as `npm run db:reset`. This **drops and recreates the database** against whatever `DATABASE_URL` is in the ambient environment. A `.env.local` on disk makes it easy to point this at the wrong database.
- `npx prisma db push --force-reset`
- `DROP DATABASE` commands
- Any command that drops/recreates entire tables

Also treat as destructive, because they move production data:
- `npm run db:copy-prod` — copies production data (customer PII) onto a local machine
- `npm run migrate:prod-to-qa*` — four near-identical variants; none of their script files exist
- `npm run db:add-a5-to-prod` — a one-off column change aimed at production

### SAFE MIGRATION COMMANDS:
- `npx prisma migrate dev` — safe incremental migrations (development)
- `npx prisma migrate deploy` — production deployments
- `npx prisma db push` — development schema updates
- `npx prisma migrate status` — check migration status

The npm wrappers `db:migrate:dev` and `db:migrate:deploy` invoke the backup script first and then migrate. Never run the development command on production.

## 🛡️ PROTECTION STRATEGIES

### 1. Create an encrypted backup

Use a compatible PostgreSQL client, Bash, Node, GnuPG 2 and shasum. Supply a direct TLS PostgreSQL connection through the environment. The script reads database name, user, password, host, port and sslmode from the URL. Use the intended project and environment. The script never sources local dotenv files.

Create a private passphrase file once, or use an existing one. Keep a recovery copy in a secure location separate from the encrypted archive. Losing it means losing access to the backup.

```bash
umask 077
mkdir -p "$HOME/.local/share/scan2ship"
export BACKUP_PASSPHRASE_FILE="$HOME/.local/share/scan2ship/production-backup.key"
# Create a new key only when one does not exist. Never overwrite a recovery key.
( set -C; openssl rand -hex 32 > "$BACKUP_PASSPHRASE_FILE" )
# With the Vercel CLI linked to the intended project
vercel env run -e production -- npm run db:backup
# Or, with DATABASE_URL already exported, run npm run db:backup.
```

The backup covers one database, including schema, data and sequences. Cluster-wide roles and server configuration require separate provisioning. The script streams a PostgreSQL custom archive into GnuPG, checks decryption and archive readability, and publishes a timestamped `.dump.gpg` file with a SHA-256 sidecar under the Git-ignored `backups/` directory. These checks do not replace a full test restore.

### 2. Restore only to a new isolated database

Use a private, disposable PostgreSQL cluster. Set `PGHOST` to its local socket directory, `PGPORT` to its port, and `PGUSER` to its local owner. Check the destination before restoring. Keep the recovery key path in `BACKUP_PASSPHRASE_FILE`.

```bash
set -euo pipefail
archive=prod_backup_YYYYMMDD_HHMMSSZ.dump.gpg  # replace with the actual filename
(cd backups && shasum -a 256 -c "$archive.sha256")
createdb --host="${PGHOST:?}" --port="${PGPORT:?}" --username="${PGUSER:?}" scan2ship_verify
gpg --batch --pinentry-mode loopback --no-symkey-cache \
  --passphrase-file "$BACKUP_PASSPHRASE_FILE" --decrypt "backups/$archive" | \
  pg_restore --host="$PGHOST" --port="$PGPORT" --username="$PGUSER" \
  --dbname=scan2ship_verify --exit-on-error --single-transaction --no-owner --no-acl
```

Compare table counts and ledger totals to the source snapshot. Explicitly point Prisma's `DATABASE_URL` at the test database before rehearsing `npx prisma migrate deploy`. Confirm the expected migration list and verify existing data after the rehearsal. Remove the isolated cluster after verification. The restored data contains sensitive information.

### 3. Check for drift before migrating

`next.config.ts` disables TypeScript checking at build time, so a mismatch between `schema.prisma` and the code will not fail the build. Verify explicitly:

```bash
npx prisma migrate status
npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "$SHADOW_DATABASE_URL"
```

### 4. Environment-specific rules
- **Development**: `npx prisma migrate dev`
- **Staging**: `npx prisma migrate deploy` with a backup
- **Production**: `npx prisma migrate deploy` with a full backup + rollback plan

## 📋 MIGRATION CHECKLIST

Before any migration:
- [ ] Full database backup taken **and verified non-empty**
- [ ] Migration tested on a copy of production data
- [ ] Migration SQL reviewed for destructive operations (`DROP`, `ALTER ... TYPE`, `NOT NULL` on an existing column)
- [ ] Explicit permission obtained for any destructive change
- [ ] Rollback plan ready
- [ ] Change documented

Note when reviewing SQL: 30 of the 34 existing foreign keys are `ON DELETE CASCADE`. Deleting a single `clients` row cascades to that tenant's entire order history **and** its credit ledger.

## Recovery

If deployment fails, check migration state and preserve new writes. Restore the backup into an isolated database first. Reconcile changes made since the snapshot before any production recovery or cutover. Never replay a dump over a live database as a routine rollback.
