# Scan2Ship

Multi-tenant logistics / shipping SaaS. Merchants create orders, generate courier waybills and labels, track shipments, and pay per order from a credit balance. Integrates with Delhivery (API) and DTDC.

- **Stack:** Next.js 15 (App Router) · TypeScript · Prisma 6 · PostgreSQL · Tailwind · deployed on Vercel
- **Scale:** ~62k LOC, 87 API routes, 27 Prisma models

---

## ⚠️ Before you start

Two things will surprise you, so they are stated up front rather than discovered:

1. **Build-time checks are disabled.** `next.config.ts` sets `typescript.ignoreBuildErrors: true` and `eslint.ignoreDuringBuilds: true`. The codebase currently has **323 TypeScript errors**, `npm run lint` **crashes** on a malformed `eslint.config.mjs`, and `npm test` runs **0 tests** (the `@next/swc-darwin-arm64` binary is missing/version-skewed). There is no CI. A green deploy means only that webpack emitted a bundle.
2. **`scripts/` is gitignored** (`.gitignore:83`). **22 of the 40 npm scripts point at files that are not in the repo**, including `prestart` — so **`npm start` does not work**. Use `npm run dev` locally. See "npm scripts" below for what actually runs.

There is a known-issues register at [`docs/audits/FULL_APP_AUDIT_2026-08-08.md`](docs/audits/FULL_APP_AUDIT_2026-08-08.md), including unauthenticated endpoints and credit-system race conditions. **Read it before working on auth, billing, or the Delhivery integration.**

---

## Getting started

```bash
npm install          # postinstall runs `prisma generate`
cp env-template.env .env.local
# fill in DATABASE_URL and JWT_SECRET (see below), then:
npx prisma migrate deploy
npm run dev          # http://localhost:3000
```

`npm run build` works. `npm start` does not (broken `prestart`) — run `next start` directly if you need a production server locally.

### Required environment variables

Only two are hard-required; the app throws at startup without them.

| Variable | Notes |
|---|---|
| `DATABASE_URL` | PostgreSQL connection string |
| `JWT_SECRET` | **Minimum 32 characters.** `src/lib/jwt-config.ts:19-45` throws if absent, too short, or a known-weak value |

Feature-gated — omit them and the corresponding feature is unavailable:

| Feature | Variables |
|---|---|
| AI address parsing | `OPENAI_API_KEY`, `OPENAI_MODEL` |
| Delhivery | `DELHIVERY_BASE_URL` (per-tenant API keys live in the `pickup_locations` table, not env) |
| Payments UI | `NEXT_PUBLIC_UPI_ID`, `NEXT_PUBLIC_PAYEE_NAME` |

> **`env-template.env` is incomplete.** 18 variables read by the code are absent from it — notably `ALLOWED_ORIGINS`, the nine `DB_POOL_*`/`DB_*` tuning vars, and the four `*_TIMEOUT` vars. It also lists 6 variables nothing reads (`MAX_FILE_SIZE`, `ALLOWED_FILE_TYPES`, `RATE_LIMIT_WINDOW`, `RATE_LIMIT_MAX_REQUESTS`, `LOG_FILE_PATH`, `NEXT_TELEMETRY_DISABLED`) — setting those has no effect.

---

## Architecture

```
src/
├── app/
│   ├── api/          Route handlers with per-route authentication
│   │                 (there is NO src/middleware.ts; no edge-level protection)
│   ├── admin/        platform + tenant admin UI
│   ├── orders/  view-orders/  settings/  reports/  credits/  tracking/
├── components/       OrderForm, OrderList (2,955 lines), modals
├── contexts/         AuthContext — JWT stored in localStorage
├── lib/              integrations, auth, credits, label generators
└── hooks/
prisma/schema.prisma  27 models, 34 migrations
```

**Multi-tenancy.** Every tenant is a `clients` row; almost every table carries `clientId`. Isolation is enforced **per query, by hand** — there is no Prisma middleware or RLS enforcing it. Any new query against a tenant-scoped table must include `clientId` in its `where`. Several existing handlers do not; see the audit.

**Auth.** JWT bearer tokens (`src/lib/auth-middleware.ts`). Roles, ascending: `child_user` → `user` → `client_admin` → `super_admin` → `master_admin`. Note `UserRole.ADMIN` appears in several routes but **is not a member of the enum**.

**Shipment booking.** Apply the [booking migration](prisma/migrations/20261224190000_shipment_bookings/migration.sql) before serving the new app. Regenerate Prisma Client and restart existing workers. Disable the old booking routes during cutover so old workers cannot bypass the guard. The migration adds one table and retains all existing data.

`POST /api/orders` requires an `Idempotency-Key`. Use a fresh UUID for a new order and reuse it on retries with the same signed-in account and payload. After a lost response, check View Orders and retry with the same key. The form stores only the submission key in session storage. Manual tracking numbers are also checked within the client and courier, including across DTDC variants.

If the earlier order is complete and the details differ, the API returns HTTP 409 with `completedSubmission`. The form keeps the draft and shows the previous reference and any tracking number. Check View Orders first. For a different shipment, choose **Create Separate Order** and confirm. The form saves the server-provided `nextKey` before sending so repeated confirmations share one booking. Further edits are checked against the original submission before confirmation. This action leaves the earlier order unchanged.

An unconfirmed booking requires courier verification. Never reset the key or rebook to work around a timeout. For an unconfirmed Delhivery request, find the reference in the courier dashboard, check the shipment and enter its waybill in **Verify and Save Order**. The server checks the [Delhivery tracking API](https://one.delhivery.com/developer-portal/document/b2c/detail/order-tracking) for a single manifested shipment matching the reference, waybill, recipient name and PIN code. It saves the order and deducts credits together. An empty or ambiguous lookup requires manual reconciliation.

If the server already saved a carrier result, **Finish Saving Order** retries only the local save. Both recovery actions use the original request with `finishOnly: true` and cannot start another shipment. Original details are held in memory while the form stays open. After a reload the user may need to restore the original details. Stale processing requests, unresolved courier results and delayed fulfillment stuck in booking require manual reconciliation. No automatic expiry releases them.

The PostgreSQL tests in `src/lib/__tests__/shipment-booking.postgres.test.ts` use mocked carriers. Set `BOOKING_TEST_DATABASE_URL` to a disposable local database named `scan2ship_booking_<suffix>` with migrations applied. The tests create synthetic data and never use the application database URL.

**Credits.** One credit per order by default (`CREDIT_COSTS` in `src/lib/credit-service.ts`). Balances live in `client_credits`, with a `credit_transactions` ledger.

---

## npm scripts

Working:

```bash
npm run dev            # dev server
npm run build          # generate client, migrate on Vercel production, build
npm run db:backup      # encrypted backup, see prisma/migrate-protection.md
npm run db:studio      # Prisma Studio
npm run db:status      # migration status
npm run db:generate    # prisma generate
npm run db:push        # push schema (dev only)
```

**Broken — the referenced files are not in the repo:**
`prestart` (so `npm start`), `build:local`, `db:migrate:safe`, `db:copy-prod`, `db:migrate-prod-to-local`, `db:sync-versions`, `db:add-a5-to-prod`, `test:api:all`, `coverage:audit`, `setup-db`, `seed`, `db:seed`, `setup-railway`, `railway`, `validate-env`, `validate-security`, `migrate:prod-to-qa{,-prisma,-direct,-corrected}`, `fix:sequences`.

**Backups** require an explicit `DATABASE_URL` and a private `BACKUP_PASSPHRASE_FILE`. The `db:migrate:dev` and `db:migrate:deploy` wrappers run the backup and then migrate. Use `npm run db:backup` alone for a backup. Vercel production builds run Prisma migrations directly, so take and verify a backup before pushing.

**Dangerous:** `db:reset` drops and recreates the database against whatever `DATABASE_URL` is in the environment. See [`prisma/migrate-protection.md`](prisma/migrate-protection.md).

---

## Database migrations

Read [`prisma/migrate-protection.md`](prisma/migrate-protection.md) first. Summary: create an encrypted backup, test a restore and rehearse migrations on an isolated copy before deployment. Note that 30 of 34 foreign keys are `ON DELETE CASCADE` — deleting one `clients` row erases that tenant's orders *and* credit ledger.

---

## Testing

The suite does not currently run — all 11 Jest suites fail to load with a missing `@next/swc-darwin-arm64` binary (pinned 15.5.7 against `next` 15.5.9). To attempt a repair:

```bash
rm -rf node_modules package-lock.json && npm install
npx jest --ci
```

Coverage is near zero regardless: 12 test files against 87 API routes.

---

## Documentation

| Document | Covers |
|---|---|
| [`docs/audits/FULL_APP_AUDIT_2026-08-08.md`](docs/audits/FULL_APP_AUDIT_2026-08-08.md) | Full audit: security, data layer, correctness, frontend, build |
| [`docs/audits/AUDIT_SUMMARY.md`](docs/audits/AUDIT_SUMMARY.md) | Delhivery API-key isolation — **partially resolved**, see its banner |
| [`docs/audits/AUDIT_DELHIVERY_RETRY_FLOW.md`](docs/audits/AUDIT_DELHIVERY_RETRY_FLOW.md) | Detailed retry-flow analysis (historical) |
| [`docs/audits/DELHIVERY_SANITIZATION_SUMMARY.md`](docs/audits/DELHIVERY_SANITIZATION_SUMMARY.md) | Field sanitization before Delhivery calls |
| [`docs/integrations/DTDC_AUDIT_REPORT.md`](docs/integrations/DTDC_AUDIT_REPORT.md) | DTDC: partial implementation, no API integration |
| [`docs/integrations/DTDC_VARIANTS_IMPLEMENTATION.md`](docs/integrations/DTDC_VARIANTS_IMPLEMENTATION.md) | DTDC / DTDC COD / DTDC Plus slip management |
| [`docs/DEPLOY_USER_CUSTOM_FROM_ADDRESS_MIGRATION.md`](docs/DEPLOY_USER_CUSTOM_FROM_ADDRESS_MIGRATION.md) | One specific migration runbook |
| [`docs/api/Scan2Ship_API_Collection.postman_collection.json`](docs/api/Scan2Ship_API_Collection.postman_collection.json) | Postman examples for the application routes |

---

### API reference

Import [`docs/api/Scan2Ship_API_Collection.postman_collection.json`](docs/api/Scan2Ship_API_Collection.postman_collection.json) into Postman.

Set `base_url`, then run **Authentication → Create Auth / Login**. The test script stores `auth_token` and `client_id` for you.

The collection is based on a dated snapshot. Check the linked source file for current role and authentication requirements.

## Deployment

Vercel, configured by `vercel.json`: 30s function timeout for `/api/**`, plus cache headers duplicated from `next.config.ts`. Builds run `npm install` (not `npm ci`), so transitive versions can drift from the lockfile. No region is set, so functions default to US-East despite this being an India-focused application.
