ALTER TABLE "orders"
  ADD COLUMN "waybillRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "waybillPrintCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "waybill_prints" (
  "id" SERIAL PRIMARY KEY,
  "orderId" INTEGER NOT NULL REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL,
  "batchId" UUID NOT NULL,
  "format" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "userName" TEXT NOT NULL,
  "printedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "waybill_prints_orderId_batchId_key" ON "waybill_prints" ("orderId", "batchId");
CREATE INDEX "waybill_prints_orderId_id_idx" ON "waybill_prints" ("orderId", "id" DESC);

-- All writers (manual edits, bookings and tracking imports) share this boundary.
-- Shipment progress, timestamps and confirmation counts do not change a label.
CREATE FUNCTION invalidate_waybill_print() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."waybillRevision" := OLD."waybillRevision" + 1;
  NEW."waybillPrintCount" := 0;
  RETURN NEW;
END;
$$;

CREATE TRIGGER order_waybill_revision BEFORE UPDATE ON "orders"
FOR EACH ROW WHEN (
  ROW(OLD.tracking_id, OLD.delhivery_waybill_number, OLD.reference_number,
      OLD.courier_service, OLD.pickup_location, OLD.name, OLD.mobile, OLD.phone,
      OLD.address, OLD.city, OLD.state, OLD.pincode, OLD.country, OLD.is_cod,
      OLD.cod_amount, OLD.package_value, OLD.total_items, OLD.weight, OLD.product_details,
      OLD.product_description, OLD.reseller_name, OLD.reseller_mobile, OLD.seller_address)
  IS DISTINCT FROM
  ROW(NEW.tracking_id, NEW.delhivery_waybill_number, NEW.reference_number,
      NEW.courier_service, NEW.pickup_location, NEW.name, NEW.mobile, NEW.phone,
      NEW.address, NEW.city, NEW.state, NEW.pincode, NEW.country, NEW.is_cod,
      NEW.cod_amount, NEW.package_value, NEW.total_items, NEW.weight, NEW.product_details,
      NEW.product_description, NEW.reseller_name, NEW.reseller_mobile, NEW.seller_address)
) EXECUTE FUNCTION invalidate_waybill_print();
