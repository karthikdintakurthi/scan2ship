# Waybill print history

Use the printer icon next to an order number in **View Orders** to see who confirmed each print, when and in which format. The count refers to confirmations for the current version of the label. Older orders start with no print recorded.

After printing from the new tab or the downloaded file, choose **Mark as printed** in Scan2Ship. Cancel for a preview, a cancelled job or a failed print. Scan2Ship has no direct connection to the physical printer. Copies made outside Scan2Ship or multiple copies in one print job cannot be counted individually.

Bulk printing uses selected orders on the current page. **Print remaining** skips already confirmed labels. **Print all** includes reprints. Failed or changed labels are excluded. If only part of a print job came out, cancel the confirmation for that batch.

**Awaiting print** includes both unconfirmed and updated orders. The **Updated** filter narrows the list to previously printed orders whose label details changed. Tracking number, recipient, sender, courier, package and payment edits on the order invalidate the old confirmation. Routine shipment status updates and changes to global print settings leave it intact.

## Database

Apply migration `20261226150000_waybill_print_history` and regenerate Prisma Client. Use the SQL migration because Prisma schema push alone omits the PostgreSQL trigger that tracks label edits. The migration starts counts at zero and preserves existing order data. Deleting an order also removes its print events.

To exercise the API, use a disposable, migrated local database named `scan2ship_print`. Set `PRINT_TEST_DATABASE_URL` to its local PostgreSQL URL and run `npx tsx scripts/waybill-print-test.ts`. Run the UI tests with `npx jest --runInBand src/components/__tests__`.
