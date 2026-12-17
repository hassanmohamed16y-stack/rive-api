-- Guest access token expiry (campaign 2). Additive and backwards compatible: one nullable column, nothing is backfilled here.
-- NULL means "issued before this column existed": those tokens keep working exactly as before (no customer loses access on deploy).
-- New guest orders get "now + 90 days". A deliberate backfill for old orders is documented in docs/GUEST_TOKEN_EXPIRY.md and is NOT part of this migration.
SET lock_timeout = '5s';

ALTER TABLE "Order" ADD COLUMN "guestAccessTokenExpiresAt" TIMESTAMP(3);
