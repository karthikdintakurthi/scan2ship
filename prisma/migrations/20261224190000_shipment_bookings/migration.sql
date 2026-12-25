-- No changes to historical orders, carrier settings or wallet rows.
CREATE TABLE "shipment_bookings" (
    "requestKey" TEXT NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'processing' CHECK ("status" IN ('processing','unconfirmed','booked','completed')),
    "reservedCredits" INTEGER NOT NULL DEFAULT 0 CHECK ("reservedCredits" >= 0),
    "trackingKey" TEXT,
    "awb" TEXT,
    "carrierOrderId" TEXT,
    "orderId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK ("status" <> 'completed' OR ("orderId" IS NOT NULL AND "reservedCredits" = 0)),
    CHECK ("status" <> 'booked' OR "awb" IS NOT NULL)
);
CREATE UNIQUE INDEX "shipment_bookings_trackingKey_key" ON "shipment_bookings"("trackingKey");
CREATE INDEX "shipment_bookings_clientId_status_createdAt_idx" ON "shipment_bookings"("clientId","status","createdAt");
