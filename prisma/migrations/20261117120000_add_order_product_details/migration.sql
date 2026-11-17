-- Optional free-text product details. Existing orders remain NULL.
ALTER TABLE "public"."orders"
  ADD COLUMN IF NOT EXISTS "product_details" TEXT;
