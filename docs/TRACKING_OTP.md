# WhatsApp verification for public tracking

With `TRACKING_OTP_ENABLED` unset or set to `false`, the tracking page and API keep their existing mobile lookup. The OTP endpoint returns 404 and sends nothing.

Setting the server flag to `true` requires verification for customers and resellers on `/tracking` and its `/api/tracking` endpoints. This includes direct requests for summaries, references, paginated orders and live tracking. The WhatsApp order pilot and [shipment alerts](FAST2SMS_TRACKING.md) keep their own settings.

**Staff tracking.** The signed-in navigation links to `/staff-tracking`. Staff can search a customer or reseller mobile number across their own client's orders, including orders created by other staff and subgroups. The search and live courier endpoints require an active account with read access and use the signed-in user's client ID. They do not send a tracking OTP or use tracking cookies. View Orders and editing permissions are unchanged. Customer shipment messages still link to `/tracking`.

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

- Visitors enter their mobile number and select **Track Orders**. The server checks the saved cookie for that number before reserving a send. Valid sessions skip the WhatsApp message and its send limits. Otherwise a code request can incur charges even for numbers without orders. No order search runs before verification. There is no automatic retry or SMS fallback.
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
