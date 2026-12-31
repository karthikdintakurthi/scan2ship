# Scan2Ship WhatsApp orders

## Current setup

The [Scan2Ship app dashboard](https://developers.facebook.com/apps/1934825727878700/dashboard/?business_id=2230749480721809) has a WhatsApp test number. The local pilot used a verified test recipient, a temporary HTTPS webhook and a test account subscription. It exercised verification, missing details and order confirmation with a manual courier. Check the callback and token before resuming testing. The temporary URL can expire. Production routing and live courier bookings remain separate rollout steps.

[Step 1. Try it out](https://developers.facebook.com/apps/1934825727878700/use_cases/customize/api-testing-v2/?business_id=2230749480721809&use_case_enum=WHATSAPP_BUSINESS_MESSAGING) shows the test number, Phone Number ID and Messaging account ID. Copy these from the test card into the private test environment. Use a separate database, vault key and Meta assets in production.

## Local verification

Use Node 22.12+ and a **fresh, disposable local PostgreSQL database**. Run from the branch root. The integration script uses the Vercel Queue SDK with a simulated HTTP transport, replaces fetch for Meta, AI and courier calls, creates synthetic tenants and leaves fixtures in that database. Use a new database for each run. It refuses non-local URLs and names outside the scan2ship_booking_ prefix.

```sh
npm ci
npx prisma generate
createdb scan2ship_booking_wa1
export WA_TEST_DATABASE_URL=postgresql://localhost/scan2ship_booking_wa1
DATABASE_URL="$WA_TEST_DATABASE_URL" npx prisma db push --skip-generate
npm run test:whatsapp
DATABASE_URL="$WA_TEST_DATABASE_URL" npm test -- --runInBand whatsapp-orders whatsapp-admin whatsapp-receipt
```

Use db push only on an empty throwaway database. The migration for an existing installation is `prisma/migrations/20261225190000_whatsapp_orders/migration.sql`. It adds four tables and leaves existing order records intact.

The test exercises delivery, duplicate notifications, delayed retries, expired leases, recovery after a failed publish, access checks and disabled-mode web orders. For a separate local Meta pilot with plain Next.js outside Vercel, run `npm run whatsapp:worker` against the isolated local database. The polling script is a local fallback. Never start it alongside deployed processing.

## Client order field requirements

Apply `20261226060000_whatsapp_field_rules` after the original WhatsApp migration and regenerate Prisma Client before running the new worker. Existing clients keep their settings and sender list. The new policy starts empty and duplicate blocking starts off.

In **Master Admin → Client Settings → WhatsApp orders → Order field requirements**, configure a client and save WhatsApp settings. These rules apply to that client's WhatsApp senders, including automatic bookings and drafts approved through the inbox. Web orders and bulk imports are unchanged.

- **Default** keeps existing behaviour, including generated references and no separate product details. Select Optional or Mandatory to capture either new field.
- **Optional** accepts supplied values. Existing shipment defaults and limits still apply to required shipping data. Optional reseller fields leave missing values blank instead of using company details.
- **Mandatory** requires an explicit value in the message, a follow-up answer or a staff correction in the inbox. Defaults cannot satisfy it. Required recipient information, positive COD amounts, serviceability and courier limits are always checked.

For example, set Order reference to Mandatory and label it "Invoice No". Set Product details to Mandatory for a client who needs a packing list. The sender can include these lines with the address or reply to the bot later.

```text
Invoice No: ORD-04582
Product details: 2 gold bangles, SKU-25
Weight: 250g
Payment: prepaid
```

Use one labelled value per line. A single requested reference or product list can be answered directly. Keep references to 80 characters using letters, digits, dots, hyphens, underscores or slashes. Leading zeros are preserved. Waybills use the existing reference format with the mobile suffix. Product details allow up to 2,000 characters and print separately from the courier's product description.

**Block duplicate order references** checks the client's orders and retained booking records before submitting a WhatsApp booking. The comparison ignores case and the generated mobile suffix. A duplicate requires a corrected reference or cancellation. This check does not change the manual order form or impose a database-wide constraint.

## Order feedback

The bot quotes the original address in request replies and updates its [WhatsApp reaction](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/reaction-messages) as the request progresses. HELP, linking and the multi-order selection menu have no address target.

| Reaction | Meaning |
| --- | --- |
| ⏳ | Extracting details or booking |
| ❓ | Missing information or a choice |
| 🟠 | Awaiting confirmation |
| ⚠️ | Review needed, possible duplicate, insufficient credits or uncertain booking |
| ✅ | Order saved with an order ID. Tracking may still be pending. |
| ❌ | Booking failed without a saved order or unresolved carrier claim |
| 🚫 | Request cancelled |

Reactions are best effort and use the same verified sender and 24-hour window as replies. A failed reaction does not trigger rebooking. Use the written receipt or STATUS to confirm the result. For an unconfirmed booking, check with support before trying again.

WhatsApp confirmations include the order ID, any supplied reference, courier and AWB or tracking status. To view the order or download its waybill, sign in to Scan2Ship and open View Orders.

## Vercel deployment checklist

1. Deploy the web project with Node.js 22 and the checked-in `vercel.json`. The deployment includes a private [Vercel Queue consumer](https://vercel.com/docs/queues/quickstart) for `scan2ship-whatsapp` and two [Vercel Cron jobs](https://vercel.com/docs/cron-jobs/manage-cron-jobs). The minute schedule requires Pro or Enterprise. Keep the system environment variables available for Vercel detection and SDK authentication. No separate worker host or database migration is needed for this change.
2. Start with **WA_ENABLED=false** and **NEXT_PUBLIC_WA_ENABLED=false**. Check the deployment's queue trigger and cron schedules. Configure the server variables below privately. Use separate preview data and credentials. The existing production build runs Prisma migrations, so check for unrelated pending migrations before rollout.
3. Deploy with both flags off and `WA_VERIFY` set. After routing approval, verify the callback at `https://app.scan2ship.in/api/whatsapp/webhook`. Only the GET verification challenge works at this stage. Message POST requests return 503. For an approved pilot, check existing client and sender access before setting `WA_ENABLED=true` and redeploying. With complete credentials, master admins can manage WhatsApp under Client Settings. Keep `NEXT_PUBLIC_WA_ENABLED=false` to hide client navigation and filters. This flag controls visibility only. Limit access through client settings and verified sender links. Scheduled jobs run on production deployments. For isolated preview testing, invoke each cron GET manually with the preview's bearer secret. Check that the private consumer receives a test notification. Avoid sending customer data through test environments.
4. Set up a test client with an active user, credits, order defaults and a **manual courier**. Do not copy live courier keys into tests. A Meta test number does not sandbox courier calls. Confirming an API courier order can book a real shipment even with automatic booking off.

| Variable | Purpose |
| --- | --- |
| NEXT_PUBLIC_WA_ENABLED | Set to true before the web build to display navigation and filters. No secrets in public variables. |
| WA_ENABLED | Enables webhook intake, dashboard actions, the queue consumer and cron processing. Default off. |
| CRON_SECRET | Random server-only value of at least 16 characters. Vercel sends this as a bearer token to both scheduled routes. Use the existing project secret if configured. |
| WA_WABA_ID | WhatsApp Business Account ID for the selected environment |
| WA_PHONE_ID | Phone Number ID for the same business account |
| WA_DISPLAY_NUMBER | Optional dialable Scan2Ship number with country code for the staff chat link |
| WA_VERSION | Graph version shown for the selected app, in vNN.N format |
| WA_SECRET | App settings → Basic → App secret, for raw webhook verification |
| WA_VERIFY | Random callback verification token. Generate privately and enter the same value in Meta. |
| WA_TOKEN | Temporary test access token, then a dedicated system-user token for production |
| WA_VAULT | Independent 32-byte encryption key encoded as 64 hex characters. Generate privately with openssl rand -hex 32 and keep a recovery copy. |
| WA_SUPPORT | Monitored support contact or link used in HELP and exception messages |
| OPENAI_API_KEY, WA_MODEL | Existing OpenAI integration. Text defaults to gpt-4o-mini and accepts the WA_MODEL override. Photos use gpt-4o as in Create Order. |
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

## Photos and screenshots

Send one Indian delivery address per photo or screenshot to the orders number. JPG and PNG files up to 5 MB are supported as photos or document attachments. Crop out unrelated conversations and other recipients. Include labelled fields such as the order reference or packing list in the caption if needed. An unquoted image starts a separate request. Reply to the bot's question to complete an existing request.

The worker uses the orders token and phone ID to [retrieve the media URL](https://www.postman.com/meta/whatsapp-business-platform/request/ptjyi84/retrieve-media-url) and [download the file](https://www.postman.com/meta/whatsapp-business-platform/request/zsq66eh/download-media). It sends the image and caption to OpenAI for extraction. The encrypted inbox stores the media identifier and caption. The download URL and image bytes stay out of the database and queue. If the image is unreadable, expired or ambiguous, send one clearer image or type the address.

## Pilot and staff workflow

- As a master admin, open System Settings → Client Management → Configure for the selected company, then WhatsApp settings. The Client Configurations list also links to this section. Only master admins can read or change the WhatsApp configuration and manage linked numbers. Enable WhatsApp orders and save the client defaults. Verify product, item count, value and weight in Client Settings. Select the courier and pickup or leave them unset to use an available default or ask. Child users must have pickup access. Duplicate pickup values are excluded.
- Link a user and enter their international WhatsApp number. Privately provide the one-time VERIFY message to that staff member. They send it to Scan2Ship within 15 minutes. When Meta hides the phone, the code binds the business-scoped identity. Only share it with the designated user. Revoke and relink to change ownership.
- Send one synthetic Indian destination per text. Try a missing PIN and use WhatsApp Reply to send only the PIN. Check that no order is created until confirmation in review mode. Try two incomplete orders and select the correct one. Verify ownership, pickup, wallet, View Orders source filter, label and courier outcome. A manual courier saves an order with tracking pending.
- Staff can use HELP, PENDING, STATUS, RESUME, CANCEL and CONFIRM with the WA reference. Prefix a new address with NEW if needed. Corrections apply before booking. Quoted replies and button choices are scoped to the sender. The dashboard can finish the same request. Client admins can view and process their company’s WhatsApp orders. Other staff see their own requests. Editing a single order leaves the saved defaults unchanged.
- Successful extraction costs 1 credit for a text request or 2 for an image request. The caption and follow-ups on that request add no separate text charge. Order creation costs 1 more credit. A successful extraction can incur its charge even if the request is later cancelled. Recharges require RESUME. Automatic booking needs both client and sender permission. Keep it off until real pilot outcomes have been checked.
- Only staff receive replies. No customer messages or proactive reminders. Outside the 24-hour service window the worker records window_closed. A fresh inbound message allows a response. Pending requests expire after seven days. The worker removes processed message history and clears closed draft details after four weeks. Normal orders, sender mappings and unresolved bookings remain. Document data processing by Meta, OpenAI and couriers before live use.

## Operations and rollback

PostgreSQL stores encrypted messages and order state. After a webhook or dashboard action commits work, the app publishes a version-only notification. No customer data travels in the queue payload. The private consumer at `/api/whatsapp/queue` claims one job per client at a time, prioritizing booking settlement. A run starts up to eight jobs within 35 seconds, then schedules continuation if it hits the limit. The function timeout is 120 seconds. Three-minute database leases and existing booking keys protect against overlapping or repeated deliveries.

- Failed jobs retry after 5 and 10 seconds. The third failure requires review. Infrastructure errors can cause queue redelivery. A worker interrupted after sending a reply but before saving its receipt can repeat that reply.
- Every minute, `/api/whatsapp/recover` processes due jobs and expired leases directly from PostgreSQL, even during queue outages. Every hour, `/api/whatsapp/maintenance` expires drafts and clears old data. While processing is enabled, both routes reject missing or invalid cron credentials. When disabled they return 204 without accessing the database.
- Monitor Vercel Queues, Cron logs, oldest queued work, failed replies and uncertain bookings. Check the inbox before retrying failed messages. Never submit a second order to fix a failed notification.

For BOOKING_UNCONFIRMED, use the courier reference and existing shipment_bookings record to reconcile with the carrier before taking further action. The workflow will not automatically book that request again. Data from actual carrier accounts and live WhatsApp traffic still requires an authorized pilot.

To pause a client immediately, disable that client or revoke its senders. For a global pause, set both WhatsApp flags to `false` and redeploy. Check earlier deployments for in-flight work before assuming all activity has stopped. Preserve pending jobs, encryption keys, tables and booking claims. Review the backlog and uncertain shipments before restarting.
