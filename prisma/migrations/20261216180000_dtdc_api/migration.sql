-- CreateTable
CREATE TABLE "public"."dtdc_accounts" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "pickup" TEXT NOT NULL,
    "production" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "customerCode" TEXT NOT NULL,
    "serviceType" TEXT NOT NULL,
    "commodity" TEXT NOT NULL,
    "riskSurcharge" BOOLEAN NOT NULL,
    "senderName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "city" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "credentials" TEXT NOT NULL,

    CONSTRAINT "dtdc_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."dtdc_bookings" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "reservedCredits" INTEGER NOT NULL DEFAULT 0,
    "awb" TEXT,
    "orderId" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "dtdc_bookings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dtdc_accounts_clientId_pickup_production_key" ON "public"."dtdc_accounts"("clientId", "pickup", "production");

-- CreateIndex
CREATE UNIQUE INDEX "dtdc_bookings_requestKey_key" ON "public"."dtdc_bookings"("requestKey");

-- CreateIndex
CREATE UNIQUE INDEX "dtdc_bookings_orderId_key" ON "public"."dtdc_bookings"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "dtdc_bookings_accountId_awb_key" ON "public"."dtdc_bookings"("accountId", "awb");

-- AddForeignKey
ALTER TABLE "public"."dtdc_accounts" ADD CONSTRAINT "dtdc_accounts_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "public"."clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."dtdc_bookings" ADD CONSTRAINT "dtdc_bookings_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "public"."dtdc_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Only one environment can book from a pickup at a time.
CREATE UNIQUE INDEX "dtdc_active_pickup" ON "public"."dtdc_accounts"("clientId", "pickup") WHERE "enabled";
