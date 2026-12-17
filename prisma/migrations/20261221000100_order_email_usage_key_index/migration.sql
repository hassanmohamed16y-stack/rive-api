-- Lookup for the per-customer coupon count. Single statement: see 20261201000000 for why.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_customerEmailKey_idx" ON "Order" ("customerEmailKey") WHERE "customerEmailKey" IS NOT NULL;
