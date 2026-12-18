-- Guest order access tokens are stored as a SHA-256 hash (lowercase hex of the UTF-8 token), never as the token itself.
--  1. add the hash column;
--  2. backfill it from the existing plain value (sha256 is built in; no extension needed);
--  3. unique index on the hash (same guarantee the plain column had);
--  4. drop the plain column (this also drops its unique index "Order_guestAccessToken_key").
-- Safe to run twice: each step checks the current shape first.
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "guestAccessTokenHash" TEXT;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'Order' AND column_name = 'guestAccessToken') THEN
    UPDATE "Order"
       SET "guestAccessTokenHash" = encode(sha256(convert_to("guestAccessToken", 'UTF8')), 'hex')
     WHERE "guestAccessToken" IS NOT NULL AND "guestAccessTokenHash" IS NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "Order_guestAccessTokenHash_key" ON "Order"("guestAccessTokenHash");

ALTER TABLE "Order" DROP COLUMN IF EXISTS "guestAccessToken";
