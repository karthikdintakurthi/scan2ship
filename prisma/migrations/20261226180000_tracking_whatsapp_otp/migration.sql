BEGIN;
CREATE TABLE "public"."tracking_otp" (
  "mobileHash" TEXT PRIMARY KEY,
  "challenge" TEXT NOT NULL,
  "codeHash" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "sessionHash" TEXT,
  "sessionExpires" TIMESTAMP(3)
);
CREATE INDEX "tracking_otp_expiresAt_idx" ON "public"."tracking_otp" ("expiresAt");
COMMIT;
