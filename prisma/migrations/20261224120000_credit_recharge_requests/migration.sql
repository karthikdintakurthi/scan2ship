CREATE TABLE "credit_recharge_requests" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "clientId" TEXT NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "requesterId" TEXT NOT NULL,
    "requesterEmail" TEXT NOT NULL,
    "transactionRef" TEXT NOT NULL UNIQUE,
    "utrNumber" TEXT NOT NULL,
    "paymentKey" TEXT UNIQUE,
    "amount" INTEGER NOT NULL CHECK ("amount" > 0),
    "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','approved','rejected')),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewerId" TEXT,
    "reason" TEXT,
    CHECK (("status" = 'rejected' AND "paymentKey" IS NULL)
        OR ("status" <> 'rejected' AND "paymentKey" IS NOT NULL AND "paymentKey" = "utrNumber")),
    CHECK (("status" = 'pending' AND "reviewedAt" IS NULL AND "reviewerId" IS NULL)
        OR ("status" <> 'pending' AND "reviewedAt" IS NOT NULL AND "reviewerId" IS NOT NULL AND "reviewerId" <> "requesterId"))
);
CREATE INDEX "credit_recharge_requests_status_createdAt_idx" ON "credit_recharge_requests"("status", "createdAt");
CREATE INDEX "credit_recharge_requests_clientId_createdAt_idx" ON "credit_recharge_requests"("clientId", "createdAt");
