-- Hot path: counting a customer's earlier uses of a coupon (checked inside every checkout that uses a coupon).
-- Order.couponId had no index (a foreign key does not create one in PostgreSQL).
-- Single statement: see 20261201000000 for why.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_couponId_idx" ON "Order" ("couponId");
