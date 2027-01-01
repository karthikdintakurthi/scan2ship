# Customer tracking notifications

This guide covers Fast2SMS, the default provider. For the direct Meta option, see [Direct Meta notifications](DIRECT_META_NOTIFICATIONS.md).

For customer verification on the tracking page, see [WhatsApp tracking OTP](TRACKING_OTP.md). The two features have independent switches.

Fast2SMS sends the approved WhatsApp utility template **tracking** (message ID **57381**) to the customer on the order. The customer must have a valid Indian mobile number. The reseller's number and the staff member who submitted the order are never used as fallback destinations.

| Position | Value |
| --- | --- |
| 1 | Masked reseller name when present, otherwise the masked company name |
| 2 | Courier display name for the client, falling back to the order's courier code |
| 3 | Tracking number or saved Delhivery waybill |
| 4 | [Single-shipment link](TRACKING_OTP.md#client-and-shipment-links) such as `https://app.scan2ship.in/tracking/4821?awb=00123`, which opens without OTP |

The [Fast2SMS template API](https://www.fast2sms.com/help/whatsapp-api-send-template/) accepts a JSON POST with the key in the authorization header. Like the supplied example, the integration uses the template account's connected sender without passing a phone number ID. Before enabling, check that template 57381 belongs to the intended Scan2Ship account and the intended sender is connected. If multiple numbers are connected, Fast2SMS can select a different number. Confirm the display name and delivery eligibility separately from template approval.

## Activation

1. Apply the checked-in Prisma migrations through `20270101120000_client_tracking_codes` and regenerate Prisma Client. The existing Vercel production build does both. Prisma db push alone does not create the database trigger.
2. Check that the deployment has the existing stable server-only `ENCRYPTION_KEY` (at least 32 characters) and `CRON_SECRET` (at least 16 characters). No WhatsApp order intake flag or additional server is required.
3. As master admin, open **System Settings → WhatsApp tracking alerts**. Save the Fast2SMS API key. It is encrypted at rest and never returned to the browser. This does not activate an inactive integration. Replacing a key preserves the current switch. Retired Fast2SMS credentials are ignored.
4. Confirm that all participating clients have customer permission for WhatsApp shipment updates. The application does not independently collect per-recipient consent. The switch covers **all clients**, including clients who never use WhatsApp to create orders. Only enable when ready for real, potentially billable messages.
5. Open **System Settings → WhatsApp tracking alerts → View alert history** for provider request IDs. The master-admin page shows the newest 25 alerts first. Search by exact order ID (with or without #), client, status or alert creation dates. Both dates are inclusive in IST. Next and Refresh keep the applied filters. Clear filters returns to the newest unfiltered page. An accepted request still needs delivery confirmation from Fast2SMS. Use its delivery report to investigate failures or unknown outcomes. Avoid replaying an order to retry messaging.

## Processing

- The migration records the first tracking assignment in the same transaction as the order. It covers immediate booking, imported orders, manual edits and later fulfillment. A rolled-back order creates no job. A notification storage failure raises a database warning and allows the order to complete.
- Existing tracked orders are never backfilled. An order created without an AWB can qualify later. Status changes, resaving an AWB or replacing it after assignment do not create another notification.
- Vercel calls the authenticated production worker at `/api/cron/fast2sms` every minute. It reads the current order and client, skips deleted, invalid or cancelled shipments and excludes unverified or staging DTDC API bookings. Parallel workers claim jobs atomically. Up to 200 attempts run per invocation, subject to a time budget.
- Explicit provider throttling permits up to three attempts. Timeouts and interrupted sends are marked unknown for review to avoid duplicate messages and charges. A pause or key removal invalidates queued work. Already submitted requests cannot be recalled.
- The existing Meta order intake, replies, pilot allowlist, order credits and courier booking flows remain separate.

## Local tests

Use a fresh disposable PostgreSQL database on localhost whose name starts with `scan2ship_booking_` followed by lowercase letters or digits. Install the schema and migration before running the integration test. For a database built using Prisma db push, apply the schema from immediately before this feature and then run the new SQL migration once.

```sh
npm run db:generate
FAST2SMS_TEST_DATABASE_URL=postgresql://localhost/scan2ship_booking_alerts npm run test:fast2sms
npm test -- --runInBand fast2sms
```

The integration script uses synthetic tenants, test credentials and mocked network calls. It leaves its fixtures in the test database.
