-- Rollback for migration 20261223000000_guest_token_hash (manual, owner-run only).
-- Data loss: a hash cannot be turned back into the token, so the restored "guestAccessToken" column is empty and every guest order token
-- issued before the rollback stops working (guests can still look an order up by order number and phone). Orders themselves are untouched.
-- Roll back the application first or at the same time: the previous build reads "guestAccessToken".
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "guestAccessToken" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "Order_guestAccessToken_key" ON "Order"("guestAccessToken");
DROP INDEX IF EXISTS "Order_guestAccessTokenHash_key";
ALTER TABLE "Order" DROP COLUMN IF EXISTS "guestAccessTokenHash";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261223000000_guest_token_hash';
COMMIT;
