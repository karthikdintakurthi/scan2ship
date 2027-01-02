# WhatsApp verification for public tracking

With `TRACKING_OTP_ENABLED` unset or set to `false`, the general `/tracking` page and API keep their existing mobile lookup. The OTP endpoint returns 404 and sends nothing.

Setting the server flag to `true` requires verification for customers and resellers for mobile lookups on `/tracking` and the matching API endpoints. This includes direct requests for summaries, references, paginated orders and live tracking. The WhatsApp order pilot and [shipment alerts](FAST2SMS_TRACKING.md) keep their own settings.

**Staff tracking.** The signed-in navigation links to `/staff-tracking`. Staff can search a customer or reseller mobile number across their own client's orders, including orders created by other staff and subgroups. The search and live courier endpoints require an active account with read access and use the signed-in user's client ID. They do not send a tracking OTP or use tracking cookies. View Orders and editing permissions are unchanged.

## Client and shipment links

Apply migration `20270101120000_client_tracking_codes` before running the new application or notification worker. Regenerate Prisma Client. Use the SQL migration to backfill existing clients and set the database sequence bounds. Each new client gets a permanent number from 1000 through 9999. The sequence never wraps. Plan to expand the range before 9,000 allocations, allowing for gaps from rolled-back inserts.

- Staff can copy the customer tracking link under **Tracking**. Master admins can copy it from **Clients**. A link such as `/tracking/4821` requires WhatsApp verification for that client. Customer and reseller mobiles both work. A disabled OTP service leaves this page unavailable. The general tracking page keeps its existing behavior.
- A verified browser can reopen the same client link with the same mobile during its grant. Codes, sessions and the forget action stay separate for each client and for general tracking. Paid-send limits apply across all links.
- Future shipment alerts use `/tracking/4821?awb=00123`. Anyone who knows both values can view the shipment status and available pickup and delivery dates without login or OTP. These links can be forwarded and have no time limit. The AWB can appear in browser history and access logs. Analytics strips the query and replaces the client code with a placeholder.
- The rate-limited `POST /api/tracking/shipment` accepts only an exact current waybill with a unique match for that active client. It cannot list orders, create a verified session or search by phone or order reference. Live DTDC and Delhivery updates use the stored order's pickup and client. Other couriers and outages show the saved status. The public response excludes names, addresses, phone numbers, locations, credentials and free-form remarks.


## Before enabling

For `TRACKING_OTP_PROVIDER=meta`, follow [Direct Meta notifications](DIRECT_META_NOTIFICATIONS.md). The following setup applies to the default provider, `fast2sms`.

1. Apply migration `20261226180000_tracking_whatsapp_otp` and regenerate Prisma Client. It adds a table for challenges and verification sessions. Leave the feature off while preparing the environment.
2. Confirm the intended Fast2SMS sender can deliver the approved English `otp` authentication template with a Copy code button. Check sender eligibility, display name status and balance. In Fast2SMS, find the numeric `message_id` in the template's sample code. The [template API](https://www.fast2sms.com/help/whatsapp-api-send-template/) receives the six-digit code as the single variable.
3. Check the encrypted Fast2SMS key under **Master admin → System Settings → WhatsApp tracking alerts**. OTP uses this shared key and the existing `ENCRYPTION_KEY`. Leave the alert switch as it is. Changing the key affects both features.
4. Set the server-only values below. Make sure the tracking site's origin is allowed by the app's security middleware. Use HTTPS in production.

| Variable | Value |
| --- | --- |
| `TRACKING_OTP_MESSAGE_ID` | Fast2SMS Message ID for `otp`. The Meta template ID and shipment template `57381` are invalid here. |
| `TRACKING_OTP_SECRET` | Dedicated random secret, generated once per environment with `openssl rand -hex 32`. Rotating it invalidates outstanding codes and sessions. |
| `TRACKING_OTP_ENABLED` | Defaults to `false`. Set to `true` and redeploy only when ready for live messages. |
| `TRACKING_OTP_REMEMBER_DAYS` | Optional. Defaults to 30. Set to 1–30 whole days to offer browser remembering. Zero or invalid values disable new long sessions. Existing sessions retain their original expiry. |

Test delivery in a restricted environment with an authorized recipient before enabling public access. Confirm the code arrives, verification opens the right merchant list or orders and a different number requires verification again. Provider acceptance alone does not confirm delivery.

**Rollback** by setting `TRACKING_OTP_ENABLED=false` and redeploying. This restores public mobile-only lookup. The new table can remain in place. While enabled, delivery or configuration failures keep orders hidden.

## Behaviour and costs

- Visitors enter their mobile number and select **Track Orders**. The server checks the saved cookie for that number before reserving a send. Valid sessions skip the WhatsApp message and its send limits. Otherwise a code request can incur charges even for numbers without orders. Mobile order searches run only after verification. There is no automatic retry or SMS fallback.
- Codes expire after five minutes and allow five attempts. Successful verification consumes the code. An accepted resend replaces the previous code.
- Send limits are one request per minute and four per hour per number, twelve per ten minutes per IP and one hundred per hour across the deployment's database. Failed provider calls also use capacity.
- **Remember this browser** is selected by default at code entry. Successful verification creates an HTTP-only cookie for the configured period (30 days by default). Uncheck it on shared devices for a ten-minute session. Reopening tracking requires entering the same number. Returning visits never extend the grant. Anyone with that browser and number can see orders while the grant remains valid.
- The page clears visible orders after ten minutes or when verification expires, whichever comes first. **Forget this device** or **Change number** ends the active grant and clears the cookie. Clearing cookies also removes browser access. Verifying the same number in another browser replaces its previous grant. An unverified send cannot revoke an existing grant.
- The app stores keyed hashes for numbers, codes and session tokens in the OTP table. Subsequent sends clean up expired rows. No worker is required.

## Local checks

Use a fresh disposable local PostgreSQL database. The integration test creates its own fixtures and simulates Fast2SMS. It needs no live credentials.

```sh
createdb scan2ship_booking_otptest
export TRACKING_OTP_TEST_DATABASE_URL=postgresql://localhost/scan2ship_booking_otptest
DATABASE_URL="$TRACKING_OTP_TEST_DATABASE_URL" ./node_modules/.bin/prisma generate
DATABASE_URL="$TRACKING_OTP_TEST_DATABASE_URL" ./node_modules/.bin/prisma db push --skip-generate
npm run test:tracking-otp
./node_modules/.bin/jest --runInBand tracking-otp
```
