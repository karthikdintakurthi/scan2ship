BEGIN;

-- Assign each existing row once. Concurrent inserts receive distinct numbers,
-- and retiring a client never redirects an old link to another business.
CREATE SEQUENCE "clients_trackingCode_seq" AS INTEGER MINVALUE 1000 MAXVALUE 9999 START WITH 1000 NO CYCLE;
ALTER TABLE "clients"
  ADD COLUMN "trackingCode" INTEGER NOT NULL DEFAULT nextval('"clients_trackingCode_seq"'::regclass),
  ADD CONSTRAINT "clients_trackingCode_range" CHECK ("trackingCode" BETWEEN 1000 AND 9999);
ALTER SEQUENCE "clients_trackingCode_seq" OWNED BY "clients"."trackingCode";
CREATE UNIQUE INDEX "clients_trackingCode_key" ON "clients" ("trackingCode");

COMMIT;
