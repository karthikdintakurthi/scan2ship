# Recharge approval and access changes

## Before switching traffic

Follow the [encrypted backup and restore procedure](../prisma/migrate-protection.md) before pushing. The rehearsal found older migration records absent from Git and pre-existing differences between Prisma and the API key, audit log, Shopify order and webhook tables. The recharge migration does not reconcile those differences. Verify the Shopify order link fields, including `clientId` and `scan2shipOrderId`, before enabling the callback.

1. Apply the additive Prisma migration `20261224120000_credit_recharge_requests` to the target database and generate the Prisma client. The existing production Vercel build runs `prisma migrate deploy`. For a separate QA database, verify the target and pending migrations before running `npx prisma migrate deploy`. This migration adds an empty queue and leaves existing balances and transactions unchanged.
2. Check that `NEXT_PUBLIC_UPI_ID` matches the receiving account at build time and that the screenshot service is configured. Confirm the site origin is in the app's allowed origins. Sign in with an active super admin who can check incoming payments.
3. If using the Delhivery-to-Shopify callback, configure a strong, unique `DELHIVERY_WEBHOOK_SECRET` on the server. Configure the sender to include `Authorization: Bearer <DELHIVERY_WEBHOOK_SECRET>` on HTTPS requests to `/api/webhooks/delhivery`. Verify sender support before cutover. If a relay is required, it must authenticate the carrier before forwarding a request. An unconfigured callback returns 503 and incorrect credentials return 401.
4. Check that each Shopify shipment has a unique Delhivery tracking number, a matching stored Shopify order link and one active Shopify integration with an access token for its client. A global Shopify credential alone is insufficient. Test a linked shipment in QA. Keep live customer notifications disabled in tests.
5. Switch all instances together. An older instance can still grant a recharge on submission. If rolling back, first disable access to the old payment submission handler and retain all pending decisions and transaction records.

## Approving a recharge

- A customer selects an amount in Wallet, pays via UPI and uploads a screenshot for the existing preliminary check. Submission queues a request. The screenshot is not saved with the request. Treat submitted payment details as unverified.
- Open **Credit Management → Pending recharges** as a super admin or master admin. Refresh the page to load new requests. The queue is in-app. The requester cannot review their own request.
- Check the actual settled payment in the receiving account. Match the UTR, amount and merchant and check for prior credit. If uncertain, reject with a reason that is safe to show the customer. A rejected UTR can be resubmitted with a new request reference.
- Approval grants one credit per rupee and writes a transaction in the same database transaction as the decision. If confirmation is interrupted, refresh the queue and check the ledger before taking further action. Avoid manual adjustments for recharges.
- Customers see their last 20 requests in Wallet after refresh. Only master admins retain separate direct balance adjustments.

## Other release checks

- Public tracking now requires both a mobile number and the full order reference or tracking number. Update any external tracking forms that submitted only a phone number. Shipment edits must send the authenticated order ID and its saved waybill.
- Verify admin registration and user management with the intended roles. Review previously created privileged accounts and reconcile historic recharges against receipts. Rotate previously exposed carrier and catalog credentials and restrict access to retained logs.
- Verify the reverse proxy sets trusted client IP headers and that production rate limiting is enabled. Check login, screenshot uploads and high-volume order processing for unexpected HTTP 429 responses.
