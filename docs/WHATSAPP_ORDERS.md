# Scan2Ship WhatsApp orders

## Current setup

The [Scan2Ship app dashboard](https://developers.facebook.com/apps/1934825727878700/dashboard/?business_id=2230749480721809) has a WhatsApp test number. The local pilot used a verified test recipient, a temporary HTTPS webhook and a test account subscription. It exercised verification, missing details and order confirmation with a manual courier. Check the callback and token before resuming testing. The temporary URL can expire. Production routing and live courier bookings remain separate rollout steps.

[Step 1. Try it out](https://developers.facebook.com/apps/1934825727878700/use_cases/customize/api-testing-v2/?business_id=2230749480721809&use_case_enum=WHATSAPP_BUSINESS_MESSAGING) shows the test number, Phone Number ID and Messaging account ID. Copy these from the test card into the private test environment. Use a separate database, vault key and Meta assets in production.

## Local verification

Use Node 20.19+ or 22.12+ and a **fresh, disposable local PostgreSQL database**. Run from the branch root. The integration script replaces fetch for all Meta, AI and courier calls, creates synthetic tenants and leaves fixtures in that database. Use a new database for each run. It refuses non-local URLs and names outside the scan2ship_booking_ prefix.

```sh
npm ci
npx prisma generate
createdb scan2ship_booking_wa1
export WA_TEST_DATABASE_URL=postgresql://localhost/scan2ship_booking_wa1
DATABASE_URL="$WA_TEST_DATABASE_URL" npx prisma db push --skip-generate
npm run test:whatsapp
DATABASE_URL="$WA_TEST_DATABASE_URL" npm test -- --runInBand whatsapp-orders
```

Use db push only on an empty throwaway database. The migration for an existing installation is `prisma/migrations/20261225190000_whatsapp_orders/migration.sql`. It adds four tables and leaves existing order records intact.

## Deployment checklist

1. Start with an isolated test web deployment and one continuously running Node worker using the same revision, PostgreSQL database and private environment. The worker can run as a separate Railway service even when the web app is hosted on Vercel. Use the repository root, install dependencies with `npm ci`, generate Prisma Client and run `npm run whatsapp:worker`. The worker has no public endpoint. Supply variables through the host. The worker does not load Next's .env files.
2. Back up the target database and review `npx prisma migrate status`. On a database with the existing migration history, apply reviewed pending migrations once with `npx prisma migrate deploy`. The existing production Vercel build also runs this command. Do not point preview builds at production. Check for drift before deployment.
3. Use `npm run build` for web with the normal Scan2Ship settings. Keep the feature disabled until the tables, secrets, worker and callback are ready. Set the public flag at build time. To verify Meta's GET challenge, the web runtime needs the private flag and complete configuration. Leave every client switched off until the pilot.
4. Set up a test client with an active user, credits, order defaults and a **manual courier**. Do not copy live courier keys into tests. A Meta test number does not sandbox courier calls. Confirming an API courier order can book a real shipment even with automatic booking off.

| Variable | Purpose |
| --- | --- |
| NEXT_PUBLIC_WA_ENABLED | Set to true before the web build to display navigation and filters. No secrets in public variables. |
| WA_ENABLED | Set to true in web and worker to enable processing. Default off. |
| WA_WABA_ID | Messaging account ID from the test card |
| WA_PHONE_ID | Phone Number ID from the same card |
| WA_DISPLAY_NUMBER | Optional dialable test number with country code for the staff chat link |
| WA_VERSION | Graph version shown for the selected app, in vNN.N format |
| WA_SECRET | App settings → Basic → App secret, for raw webhook verification |
| WA_VERIFY | Random callback verification token. Generate privately and enter the same value in Meta. |
| WA_TOKEN | Temporary test access token, then a dedicated system-user token for production |
| WA_VAULT | Independent 32-byte encryption key encoded as 64 hex characters. Generate privately with openssl rand -hex 32 and keep a recovery copy. |
| WA_SUPPORT | Monitored support contact or link used in HELP and exception messages |
| OPENAI_API_KEY, WA_MODEL | Existing OpenAI integration, optional model override. Default gpt-4o-mini. |
| DATABASE_URL, ENCRYPTION_KEY | Shared deployment database and existing application key for carrier credentials |

Keep credentials in the host secret store. The app secret, callback verification string, access token and data encryption key are different values. Never regenerate the vault key to troubleshoot delivery. Protect database backups. Disable body, authorization header and query string logging on the callback.

## Connect Meta

1. In **Use cases → Connect on WhatsApp → Basic setup → Step 1. Try it out**, choose the provisioned test sender. Under **To**, add only the authorized tester and have them complete verification privately. Create the test token through the dashboard and save it directly to the host. An outbound sample is optional and requires permission.
2. Open [Step 2. Production setup](https://developers.facebook.com/apps/1934825727878700/use_cases/customize/wa-configurations-v2/?business_id=2230749480721809&use_case_enum=WHATSAPP_BUSINESS_MESSAGING). Expand the webhook section. Use `https://YOUR-TEST-ORIGIN/api/whatsapp/webhook` and WA_VERIFY. Choose **Verify and save**. Ensure this route alone bypasses preview sign-in. The callback must echo the challenge without a redirect. Subscribe to **messages**.
3. Confirm the intended app appears in `GET /<VERSION>/<WABA_ID>/subscribed_apps` on graph.facebook.com using a server-side bearer token. Inspect `GET /<VERSION>/<PHONE_ID>?fields=webhook_configuration` and any account override. A permission error means unknown. Record prior settings. Only after approval, if missing, subscribe with `POST /<VERSION>/<WABA_ID>/subscribed_apps` and read it back. A phone override can supersede an account override and the default app callback.
4. Use the dashboard webhook test first. The app dashboard warns that unpublished apps are limited to test webhooks. A sample event with an unrelated sender or phone should be acknowledged without creating an order. Check the selected app's current test restrictions before expecting real inbound delivery. Do not publish to bypass testing.
5. For live use, review **Step 3. Business verification**, privacy and deletion URLs, support, permissions, app publication requirements, and the actual receiving number. In Business Settings → Users → System users, assign the dedicated Scan2Ship app and intended WhatsApp and Messaging account assets. Review whatsapp_business_messaging for replies and whatsapp_business_management for administrative subscription checks. Limit administrative credentials to setup. Document token expiry and rotation. Get approval before changing routing, privileges, production assets, payment or publishing.
6. Check the business number, callback, subscriptions and overrides again for production. Test with a fresh authorized forward and ordinary privileges before expanding access. Never deregister an existing number to debug routing.

See Meta's [webhook setup](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint), [sender identifiers](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids), [account subscriptions](https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-account/subscribed-apps-api) and [messaging policy](https://business.whatsapp.com/policy).

## Pilot and staff workflow

- As a master admin, open System Settings → Client Management → Configure for the selected company, then WhatsApp settings. The Client Configurations list also links to this section. Only master admins can read or change the WhatsApp configuration and manage linked numbers. Enable WhatsApp orders and save the client defaults. Verify product, item count, value and weight in Client Settings. Select the courier and pickup or leave them unset to use an available default or ask. Child users must have pickup access. Duplicate pickup values are excluded.
- Link a user and enter their international WhatsApp number. Privately provide the one-time VERIFY message to that staff member. They send it to Scan2Ship within 15 minutes. When Meta hides the phone, the code binds the business-scoped identity. Only share it with the designated user. Revoke and relink to change ownership.
- Send one synthetic Indian destination per text. Try a missing PIN and use WhatsApp Reply to send only the PIN. Check that no order is created until confirmation in review mode. Try two incomplete orders and select the correct one. Verify ownership, pickup, wallet, View Orders source filter, label and courier outcome. A manual courier saves an order with tracking pending.
- Staff can use HELP, PENDING, STATUS, RESUME, CANCEL and CONFIRM with the WA reference. Prefix a new address with NEW if needed. Corrections apply before booking. Quoted replies and button choices are scoped to the sender. The dashboard can finish the same request. Client admins can view and process their company’s WhatsApp orders. Other staff see their own requests. Editing a single order leaves the saved defaults unchanged.
- Successful AI extraction and final order each use the existing base credit cost once. A successful extraction can incur its credit even if the request is later cancelled. Recharges require RESUME. Automatic booking needs both client and sender permission. Keep it off until real pilot outcomes have been checked.
- Only staff receive replies. No customer messages or proactive reminders. Outside the 24-hour service window the worker records window_closed. A fresh inbound message allows a response. Pending requests expire after seven days. The worker removes processed message history and clears closed draft details after four weeks. Normal orders, sender mappings and unresolved bookings remain. Document data processing by Meta, OpenAI and couriers before live use.

## Operations and rollback

The callback commits a unique encrypted inbox record. The worker checks PostgreSQL every second when idle, prioritizes booking settlement, and leases work for three minutes. Monitor oldest queued work, worker uptime, failed replies and unconfirmed bookings. Retry failed messages in the inbox. If a reply was lost, check status before resending. Never submit a second order to fix a failed notification.

For BOOKING_UNCONFIRMED, use the courier reference and existing shipment_bookings record to reconcile with the carrier before taking further action. The workflow will not automatically book that request again. Data from actual carrier accounts and live WhatsApp traffic still requires an authorized pilot.

To pause, turn off the client or revoke the sender. For a global pause, stop the worker and turn off WA_ENABLED on web. Preserve pending jobs, encryption keys, tables and booking claims. Restore prior routing, deployment and token versions only where changed. Review the backlog and uncertain shipments before restarting. Rebuild without NEXT_PUBLIC_WA_ENABLED to hide the UI.
