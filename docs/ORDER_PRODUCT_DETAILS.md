# Optional order product details

Orders have a nullable `product_details` TEXT column for user-entered product lists, SKUs, quantities and notes. This is separate from the existing `product_description` and structured Catalog `products` fields.

- Create Order shows a four-row optional textarea immediately before the COD checkbox.
- The field accepts up to 2,000 characters. APIs reject non-text or excessive content, normalize CRLF to LF, trim outer whitespace, and store blank text as NULL.
- Successful creation and Reset Form clear the field. Configuration refresh and AI address extraction preserve it.
- View Orders displays multiline details and supports editing and clearing them. Editing only this field does not call Delhivery.
- Customer order history, Excel exports, external order create/list responses and the order-created webhook payload include the field. The webhook payload uses `productDetails`, consistent with its other camelCase keys.
- Standard, thermal, A5 and 4R waybills show Product Details only when populated. Single and bulk printing preserve line breaks and escape user text as plain text. Long text may continue onto additional printed pages; barcodes are not resized to make room.

## Migration and deployment

Migration: `prisma/migrations/20261117120000_add_order_product_details/migration.sql`.

The migration only adds an optional column; existing orders remain NULL. Regenerate Prisma Client and apply the migration before running the updated application:

```sh
npx prisma generate
npx prisma migrate deploy
```

Ensure the commands use the intended database environment. Prisma CLI does not automatically read `.env.local`. Restart a running development server after generating Prisma Client: hot reload can retain the old client instance. Order creation now checks both the running client's field metadata and the database column before contacting a carrier. The existing production build hook applies pending migrations during production deployment. Do not use a reset or force-reset command for this change.

## Verification

Focused regression tests:

```sh
npm test -- --ci --runInBand --watch=false --runTestsByPath \
  src/lib/__tests__/product-details.test.ts \
  src/app/api/__tests__/product-details.test.ts
```

These cover optional/clear behavior, validation, tenant/subgroup access, external APIs, escaping, maximum-length content, individual/bulk thermal, A5 and 4R renderers, and preventing carrier calls when Prisma Client or database schema is stale.

Local verification also covered actual PostgreSQL create/read/update/clear within a rolled-back transaction; browser creation, edit, clear, reset, Catalog-order editing, Excel export, bulk waybills and mobile layout using mocked APIs; and standard/thermal/A5/4R printed page bounds with long content. After restarting the development server, the real local create/read/update/clear APIs were verified using a temporary test tenant and manual courier, then the test records were removed. No real carrier requests were made by these checks.
