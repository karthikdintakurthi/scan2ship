# Deploy user_custom_from_address migration (with backup)

Use the [encrypted backup and restore instructions](../prisma/migrate-protection.md) before deployment. The tracked backup script creates a GnuPG-encrypted PostgreSQL custom archive. Restore with GnuPG and `pg_restore` into an isolated database. The historical combined backup and deployment script is absent from this branch.

Check the target and pending migrations with `npx prisma migrate status`. Rehearse the deployment on the restored database before deploying to production.

## Migration content

- Creates table `user_custom_from_address` (id, userId, overwriteFromAddress, courierServiceCode, customAddress, createdAt, updatedAt).
- No existing tables or data are modified.
