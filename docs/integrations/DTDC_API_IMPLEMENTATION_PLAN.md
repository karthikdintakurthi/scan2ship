# DTDC API integration plan for Scan2Ship

## Implemented scope and setup

The Scan2Ship order form now supports DTDC API booking, on-demand tracking and cancellation on deletion. The original design review below describes a broader rollout. Official DTDC labels, scheduled tracking and partner imports remain separate work.

1. Apply the [database migration](../../prisma/migrations/20261216180000_dtdc_api/migration.sql), run `npx prisma generate` and restart the app. Use `npx prisma migrate deploy` on databases managed by Prisma Migrate. The partial unique index in the SQL migration enforces one active environment per pickup.
2. Configure the existing server-only `ENCRYPTION_KEY` with a stable secret of at least 32 characters. Keep the same key across instances and restarts. Changing it requires re-encrypting credentials first.
3. As super admin or master admin, open **Admin → DTDC API**. Choose the client, an existing pickup location and staging. Enter the booking key, customer code, contracted service type, commodity, risk setting, DTDC tracking token and sender details. Enable booking and save. Blank secret fields on subsequent saves preserve their values. Each pickup and environment has separate credentials.
4. Reload **Create Order**, select **DTDC API** (`dtdc_api`) and the enabled pickup, and enter the weight in grams. The server uses the same 10 × 10 × 10 cm default as Delhivery. Staging creates local orders and uses local order credits. Use a test client. Check the returned AWB in **View Orders** and click it to open or refresh tracking. The modal reads live status on demand without updating bulk list filters.
5. After DTDC staging verification, configure and explicitly enable production for that pickup. This switches off new staging bookings there. Existing bookings still resolve their original environment. To pause, uncheck the active environment and save. Keep historical credentials available for tracking.

**Tracking manual slips** — In **View Orders**, click the tracking number for any courier code beginning with `dtdc` (case-insensitive), including `dtdc`, `dtdc_cod`, `dtdc_plus` and `dtdc_api`. Orders with a linked booking keep the original account. Other orders use the enabled DTDC account for the same client and pickup location. Tracking an existing slip never books a shipment or consumes an order credit. Only `dtdc_api` triggers automatic booking.

**Recovery** — The form reuses an idempotency key for retries until success or reset. A confirmed rejection releases the credit. For an unknown outcome, check the displayed customer reference with DTDC before starting over. The `dtdc_bookings` row records the request and any assigned AWB. If the app failed after receiving an AWB, retry the unchanged submission without resetting. Investigate stale rows with no order and a nonzero reservation before releasing credits.

**Deleting orders** — Both delete endpoints require a matching cancellation confirmation for each DTDC or Delhivery order. DTDC API orders use the original booking account even when it is disabled for new bookings. Manual DTDC variants use the enabled account for the same client and pickup. If the waybill or account is missing, the carrier refuses the request, or the outcome is unclear, the order stays in Scan2Ship. View Orders lists failures by order ID. In a mixed batch, confirmed orders are deleted individually and only deleted orders qualify for inventory restoration. Check uncertain outcomes with the carrier before retrying.

**Verification** — Tested in a local browser with simulated carrier responses, including role checks, tenant isolation, concurrent submissions, rejected bookings, credit handling and tracking refresh. Live carrier behavior still requires DTDC credentials.

## Original design review

Reviewed 16 December 2026 against commit `2ca25b3`. The DTDC contracts below come from the supplied PDFs.

**Recommendation** — Pilot API booking for one merchant, one pickup location and one confirmed service. Keep the existing manual slip mode as the default for `dtdc`, `dtdc_cod` and `dtdc_plus`. Save the selected mode and carrier account on each shipment so future settings changes cannot convert historical slips into API bookings.

Start with domestic, forward, single-parcel orders entered in Scan2Ship. Include prepaid and contract-approved COD, official PDF labels, explicit cancellation and tracking on demand. Add scheduled tracking after DTDC confirms quotas. Defer multi-piece, reverse, international and automatic partner/Shopify booking until their inputs and workflows are covered. The four guides do not describe pickup scheduling, rates or pincode serviceability.

## 1. What DTDC provides

### Booking, label and cancellation

Use the `api-key` header on the server. The shared path prefix is `/api/customer/integration/consignment`. The staging host is `https://alphademodashboardapi.shipsy.io`. Booking and label production use `https://pxapi.dtdc.in`.

| Guide and pages | Method and suffix | Contract and handling |
| --- | --- | --- |
| 2. Order Upload v2, pp. 2–10 | POST `/softdata` | Send JSON with a `consignments` array. Start with one entry. HTTP 200 can contain individual failures. Check `status`, match `data[]` by `customer_reference_number`, require `success: true` and a nonempty `reference_number`. Save the latter as the airway bill (AWB). Keep any `pieces[].reference_number` separate. |
| 3. Shipping Label v2, pp. 2–8 | GET `/shippinglabel/stream` | Query by AWB in `reference_number`, required `label_code` and optional `label_format` (default `pdf`). Raw PDF is the simplest path. The Base64 example wraps `label` and `referenceNumber` in JSON despite the prose describing a string. |
| 4. Cancellation v2, pp. 2–4 | POST `/cancel` | Send JSON `{"AWBNo":["<awb>"],"customerCode":"<code>"}`. Check the envelope and require an individually successful matching `successConsignments[].reference_number`. A missing or unrelated result cannot confirm cancellation. |

**Cancellation transport** — The production endpoint uses HTTPS at `https://pxapi.dtdc.in/api/customer/integration/consignment/cancel`. The guide prints HTTP. The client refuses redirects and only sends one AWB per request. The sample request and response AWBs differ, so the client verifies the returned AWB against the actual request. An HTTPS OPTIONS check succeeded. Cancellation POSTs have been tested with simulated responses only.

For these APIs, handle 400 as invalid input and 401 as an account problem. Check the response type and body even on 200. The label and cancellation response tables repeat booking language, so rely on action-specific checks and validate using staging fixtures.

### Pull tracking

Guide 5, REST Tracking v4, pp. 2–3 describes **separate credentials and hosts**. Pages 4–6 define fields and pp. 7–15 show a full journey including a failed delivery followed by success.

| Environment | HTTPS host | Tracking path |
| --- | --- | --- |
| Staging | `dtdcstagingapi.dtdc.com` | `/dtdc-tracking-api/dtdc-api/rest/JSONCnTrk/getTrackDetails` (verify spacing in the PDF) |
| Production | `blktracksvc.dtdc.com` | `/dtdc-api/rest/JSONCnTrk/getTrackDetails` |

1. In **Admin → DTDC API**, select the client and pickup. The form opens the active environment, or Staging for a new pickup. For an existing account, confirm the environment shown in View Orders, paste the DTDC token into **Tracking token**, then choose **Save Production tracking token only** or the corresponding Staging button. This replaces legacy login credentials while keeping the booking key and booking settings. The saved indicator confirms storage. Click the tracking number in View Orders to check that DTDC accepts the token. No database migration is needed.
2. The server sends the token directly in `x-access-token` with a JSON POST body of `{"trkType":"cnno","strcnno":"<awb>","addtnlDtl":"Y"}`. If the token expires or DTDC revokes it, a super admin must save a replacement for the corresponding pickup and environment.
3. Check `statusFlag`, `status`, `errorDetails` and `trackHeader.strShipmentNo`. Reject mismatches. Use `trackHeader.strStatus` for the current summary and `trackDetails[]` for history. Parse DDMMYYYY and HHMM explicitly, confirm the timezone and handle `sTrRemarks` versus `strRemarks`. Ignore OTPs and unnecessary recipient details.

## 2. Booking field map

The current [order form](../../src/components/OrderForm.tsx) records grams and item count. The [Prisma schema](../../prisma/schema.prisma) has optional dimensions, while pickup locations store a code and label without a structured sender address. Complete these inputs before spending credits or contacting DTDC.

| DTDC fields | Scan2Ship source and validation |
| --- | --- |
| `customer_code`, `service_type_id`, `load_type`, `consignment_type` | Configure by merchant account, pickup and courier code. Use contracted values. Examples include B2C PREMIUM and B2C PRIORITY. Do not infer a product from “Plus” or “COD”. Pilot with `Forward` and an approved load type. |
| `customer_reference_number`, `reference_number` | Persist a stable opaque order reference unique within the carrier account. Preserve the merchant's `orders.reference_number`, which may include a phone number. Leave the optional AWB input unset for carrier allocation once confirmed. Write the returned parent AWB to `orders.tracking_id` as a string. |
| `origin_details`, `destination_details` | Require name, phone, address_line_1, pincode, city and state for each. Add a structured pickup profile. Use order name, mobile, address, pincode, city and state for destination. Validate seller address overrides. A free-text override alone cannot satisfy the sender fields. |
| `return_details` | Optional complete contact with `city_name` and `state_name`. Existing return address and pincode alone are insufficient. |
| `weight`, `weight_unit`, `length`, `width`, `height`, `dimension_unit` | Convert grams to kilograms once (250 g → "0.25"). Default each missing dimension to 10 cm. Preserve positive API overrides in `shipment_length`, `shipment_breadth`, `shipment_height`. Serialize numeric fields as strings using `KG` and `CM`. |
| `num_pieces`, `pieces_detail` | Use "1" for a single parcel even when `total_items` exceeds one. Later require description, declared value, weight and dimensions for each parcel and validate the count. |
| `declared_value`, `commodity_id`, `description`, `is_risk_surcharge_applicable` | Map validated `package_value` separately from COD. Require an approved commodity ID or name. Limit `product_description` to 250 characters. Configure the risk choice explicitly. Test a JSON boolean as defined in the table against the sample's quoted value. |
| `cod_collection_mode`, `cod_amount` | When `is_cod` is true, require an eligible service and positive amount, send `CASH` and the formatted amount. Verify omission versus empty strings for prepaid. Resolve conflicts between service choice and the COD flag. |
| `eway_bill`, `invoice_number`, `invoice_date` | Map `ewbn` (12-character limit), invoice number and date when applicable. Confirm date formatting and account-specific requirements. |

## 3. Implementation sequence

### A. Account settings and durable shipment state

- Add tenant-scoped DTDC accounts and pickup/service mappings in Prisma. Store secret references or encrypted credentials, environment, customer code, service IDs, sender details, defaults and mode. Keep keys and tracking credentials out of browser responses. Admin settings should show only configured state and masked identifiers.
- Add a shipment record keyed by tenant and order with account, environment, mode, stable customer reference, AWB, booking and cancellation states, last safe error, attempt timestamps and last successful tracking sync. Enforce uniqueness for account references and assigned AWBs. Store sanitized scan events separately. Preserve existing Delhivery fields and treat legacy orders without a shipment record as manual for DTDC.
- Build server-only booking, label, cancellation and tracking clients under `src/lib/dtdc/`. Use fixed HTTPS hosts, timeouts, typed response validation and sanitized diagnostics. Require an authenticated actor, tenant ownership, pickup access and applicable child-user restrictions before each operation. Resolve credentials from the stored account.

### B. Order creation and recovery

- In [OrderForm](../../src/components/OrderForm.tsx) and [settings](../../src/app/settings/page.tsx), gate slip autofill, post-submit consumption and reset logic by mode. Hide manual tracking input in API mode. In [POST /api/orders](../../src/app/api/orders/route.ts), resolve the mode again, allowlist request fields and reject supplied AWBs for automatic allocation.
- Save the order, unique submission key, pending shipment and a credit reservation atomically. Claim the booking once, then call DTDC outside the transaction. On matched success, persist the AWB, set `tracking_status` to `manifested`, finalize one charge and trigger downstream inventory work once. On confirmed rejection release the reservation and allow correction. Align the reservation policy with the existing per-order ledger before rollout.
- On timeout, malformed success or a lost database write, mark the attempt for reconciliation. Recover stale in-progress attempts. Show “Check booking” and block resubmission, slip fallback and deletion. Reconcile by verified reference lookup or carrier support. An empty tracking response alone cannot prove that booking failed. Retry only after absence is confirmed.
- Guard [external orders](../../src/app/api/external/orders/route.ts), [Shopify conversion](../../src/app/api/shopify/webhooks/route.ts) and [fulfillment](../../src/app/api/orders/[id]/fulfill/route.ts) against bypassing this logic or sending DTDC orders to Delhivery. Normalize service names to codes. Until supported, hold imported API orders for review or reject unsupported submissions explicitly.

### C. Official labels and cancellation

- Add an authenticated order-scoped DTDC label route. Offer `SHIP_LABEL_4X6`, `SHIP_LABEL_A4` and `SHIP_LABEL_A6` as supported by the account. The guide lists no A5 shipping label. Validate the PDF and stream it privately with no-store caching. [OrderList](../../src/components/OrderList.tsx) currently reads [waybills](../../src/app/api/orders/[id]/waybill/route.ts) as HTML. Open DTDC PDFs as blobs and split mixed bulk jobs by format. Preserve local HTML printing for manual shipments.
- Add an explicit cancel action with confirmation. Lock against duplicate requests, retain the AWB and audit history, and show each result separately. A refusal leaves the shipment active. An uncertain response requires reconciliation. Block both [single delete](../../src/app/api/orders/[id]/route.ts) and [bulk delete](../../src/app/api/orders/route.ts) for unresolved or active API shipments. Apply any approved stock restoration or credit reversal once after confirmed cancellation.

### D. Tracking and rollout

- Add an authenticated refresh by order ID. Update [TrackingModal](../../src/components/TrackingModal.tsx), [status badges](../../src/components/TrackingStatusLabel.tsx), list filters and bulk refresh. Never take carrier secrets from the browser. Keep live pulls separate from the [public mobile lookup](../../src/app/api/tracking/route.ts). Expose only a limited cached summary after appropriate access checks.
- Map pickup awaited/scheduled to awaiting dispatch, picked up to in transit, `OUTDLV` to out for delivery, `NONDLV` to attempted and `DLV` to delivered. Distinguish held, return initiated and returned. Use exact codes and the current header, preserve unknowns and prevent older scans or “no data” from overwriting newer results. Deduplicate events by shipment, code, timestamp and location.
- Enable a staging pilot, then one production merchant after approval. Track unknown bookings, duplicate charges, label failures, cancellation mismatches and stale tracking. Stop new API bookings with a switch while retaining label, tracking and cancellation access for already booked AWBs.

## 4. Release checks

| Check | Pass condition |
| --- | --- |
| Contract confirmation | DTDC supplies staging access for both systems, service and commodity mappings, scan codes, HTTPS cancellation, cancellation window, duplicate-reference behavior, token format, tracking path, timezone and quotas. Verify units, risk flag and COD examples with synthetic data. |
| Booking and recovery | Concurrent submits produce one order, AWB and charge. Exercise invalid inputs, 400/401, 200 with failed entries, dropped responses and failure after remote acceptance. Recovery preserves the original reference and never consumes a slip. |
| Labels and cancellation | Print a scannable test PDF, reject JSON masquerading as a PDF, verify mixed print batches, mismatched AWBs, partial cancellation and repeated clicks. Failed cancellation preserves the order and inventory. |
| Tracking and isolation | Replay the guide's failed attempt followed by delivery, expired token, unknown scan, duplicate event and out-of-order response. Cross-tenant and restricted-user requests fail before any DTDC call. No credentials, raw tracking URLs or personal payloads in logs. |
| Regression | All three manual variants still allocate slips independently. Delhivery, India Post, local labels, imported orders and existing order history continue to work with API mode off. |

### Local baseline

On a fresh isolated database, Chromium completed login, opened Create Order and View Orders and received HTTP 200 for each manual DTDC slip lookup. The first [order configuration request](../../src/app/api/order-config/route.ts) previously returned 500 after creating defaults. The handler now allows assignment of the newly created configuration. The optional Catalog integration returned 400 without configuration. No real orders or DTDC requests were made.
