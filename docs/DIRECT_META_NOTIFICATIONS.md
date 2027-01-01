# Direct Meta WhatsApp notifications

Scan2Ship can send tracking verification codes and first-tracking alerts directly through WhatsApp Cloud API. Each feature can use Meta or Fast2SMS independently. An upgrade keeps the current provider and activation state. Tracking verification defaults to off.

## Routing

| Purpose | Sender | Configuration |
| --- | --- | --- |
| Incoming staff messages, replies and reactions for order creation | US number ending in 4641 | Keep the existing `WA_PHONE_ID`, `WA_WABA_ID`, order flags and client settings |
| Tracking OTP and shipment alerts | India number ending in 7023 | `WA_NOTIFICATION_PHONE_ID` and `WA_NOTIFICATION_WABA_ID` |

Confirm both IDs in the Scan2Ship Meta app before rollout. The expected Indian phone ID is `1579021768620552` and the US phone ID is `1583746051478822`. Use the WhatsApp Business Account (WABA) ID that owns the Indian sender in the direct app. Check which account owns each template, since the IDs shown in Fast2SMS can differ. Never put a phone number, business portfolio ID or Fast2SMS message ID in a Meta template field.

Both senders may share a WABA. The server requires distinct phone IDs. Only signed delivery updates from the configured customer sender and account are processed for notifications. Text sent to that number cannot start an order. The US order flow still uses the existing courier integrations to book waybills.

## Meta preparation

1. Check that the Indian number is connected and eligible to send. Verify the account's billing setup and sending limits. Confirm the app's system user can message using this sender with `whatsapp_business_messaging`.
2. Verify that the same Meta app is subscribed to the Indian sender's WABA with the `messages` webhook field. Use the existing callback at [Scan2Ship's webhook](https://app.scan2ship.in/api/whatsapp/webhook) and the same app secret and verification token. Preserve the order sender's subscription.
3. Obtain approval for the templates used by this app. Use the approved template names and exact language codes. The names below are examples.
   - **Authentication** — `scan2ship_tracking_otp`, with Copy code, a security recommendation and five-minute expiration. Scan2Ship sends the same six digits in the body and button at index 0. See [Meta's authentication template example](https://www.postman.com/meta/whatsapp-business-platform/request/6vkv46u/create-authentication-template-w-otp-copy-code-button).
   - **Utility** — `scan2ship_shipment_update`, with four positional text parameters in the body. Use the masked merchant name, courier, tracking number and tracking page URL in that order. Avoid variable headers or buttons. See [Meta's text template example](https://www.postman.com/meta/whatsapp-business-platform/request/o65u5m5/send-message-template-text).

Scan2Ship fills `{{1}}` with the masked reseller name, falling back to the masked company name. For example, “Example Store” becomes “E••••e”. The fourth parameter is a [single-shipment link](TRACKING_OTP.md#client-and-shipment-links) such as `https://app.scan2ship.in/tracking/4821?awb=00123`. The recipient can open the status directly without a verification message.

## Deployment and activation

Apply the Prisma migrations through `20270101120000_client_tracking_codes` and regenerate Prisma Client. The existing order trigger requires migrations. A schema-only push omits it. The migrations retain existing credentials and pending alerts and assign a permanent four-digit code to each client.

Set the following **server-only** values in the environment being tested. Keep secrets in the deployment's secret store.

| Variable | Purpose |
| --- | --- |
| `WA_VERSION`, `WA_SECRET`, `WA_VERIFY` | Existing Graph API version, app secret and webhook verification token for the same Meta app |
| `WA_NOTIFICATION_PHONE_ID`, `WA_NOTIFICATION_WABA_ID` | Indian sender and its direct WABA |
| `WA_NOTIFICATION_TOKEN` | Optional separate system user token. If blank, the app uses `WA_TOKEN`, which must then have access to both senders |
| `WA_OTP_TEMPLATE`, `WA_OTP_LANGUAGE` | Approved authentication name and language, default language `en` |
| `WA_SHIPMENT_TEMPLATE`, `WA_SHIPMENT_LANGUAGE` | Approved utility name and language, default language `en` |
| `TRACKING_OTP_PROVIDER` | `meta` or `fast2sms` (default) |
| `TRACKING_OTP_SECRET` | Dedicated random secret for code and session hashes. Keep the existing secret stable or generate one with `openssl rand -hex 32` |
| `TRACKING_OTP_ENABLED` | Keep `false` until the authentication template has been tested. Enabling affects all public tracking lookups |
| `CRON_SECRET` | Existing secret of at least 16 characters for the shipment worker and receipt cleanup |

Only the chosen feature's template is required. Use different names when configuring both. A direct Meta send needs no Fast2SMS key.

1. Validate the templates with an authorized test recipient in a restricted environment. Real messages can incur charges. Confirm the OTP arrives, verification works once, and the code expires after five minutes. Verify a synthetic shipment produces one alert and the webhook updates it. The scheduled worker at `/api/cron/fast2sms` only runs on Vercel production. The local integration test invokes the worker directly.
2. For OTP, deploy with `TRACKING_OTP_PROVIDER=meta` and `TRACKING_OTP_ENABLED=true` only after confirming delivery. See [tracking protection and limits](TRACKING_OTP.md).
3. For shipment alerts, use **Master admin → System Settings → WhatsApp tracking alerts**. Pause active alerts before changing providers. Select **Meta WhatsApp Cloud API**, confirm that all clients have permission to send customer updates and enable. This affects all clients on future first tracking assignments. Existing tracked orders are never backfilled.

## Monitoring and rollback

- The settings page shows 24-hour Meta OTP counts, including immediate rejections and failed delivery callbacks. **View alert history** shows shipment status, sanitized failure reasons and a hashed Meta reference. Refresh to see new events. Accepted indicates provider acknowledgment. Look for delivered or read to confirm receipt.
- Check numeric codes such as `meta_132000` against the approved template and sender configuration. An HTTP status is used if no numeric Meta code is available. The receipt table omits phone numbers, codes, message bodies and raw WhatsApp message IDs. The existing cron removes receipt rows older than 30 days. Shipment history remains available.
- There is no automatic provider failover. Only explicit HTTP 429 throttling can requeue a Meta shipment, with three total attempts. Timeouts and ambiguous responses require review. Never rebook a shipment to replay an alert.
- To restore tracking without verification, set `TRACKING_OTP_ENABLED=false` and redeploy. To return to Fast2SMS verification, first validate its key, sender and [OTP message ID](TRACKING_OTP.md), then set `TRACKING_OTP_PROVIDER=fast2sms` and redeploy.
- To revert alerts, disable them and follow the [Fast2SMS setup](FAST2SMS_TRACKING.md). Pausing skips pending jobs. In-flight requests may complete. Keep webhook routing active for outstanding receipts.

## Local verification

Use a new disposable PostgreSQL database for each run. The integration script creates synthetic fixtures and intercepts HTTP requests. It uses no live messaging credentials.

```sh
createdb scan2ship_booking_metatest
export META_TEST_DATABASE_URL=postgresql://localhost/scan2ship_booking_metatest
DATABASE_URL="$META_TEST_DATABASE_URL" ./node_modules/.bin/prisma migrate deploy
DATABASE_URL="$META_TEST_DATABASE_URL" ./node_modules/.bin/prisma generate
npm run test:meta-notifications
./node_modules/.bin/jest --runInBand 'customer-templates|fast2sms|tracking-otp'
```
