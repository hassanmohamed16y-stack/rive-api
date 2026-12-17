-- Hot path: "customers who ordered before" (push notification) and the per-customer coupon check search
-- Order.shippingPhone with LIKE '%digits%', which scanned the whole table (21 ms at 200k orders, growing linearly).
-- One statement per migration file on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block,
-- and Prisma wraps a multi-statement file in one. CONCURRENTLY keeps checkout writes unblocked. If a build is
-- interrupted it leaves an INVALID index: drop it (prisma/rollback) and rerun.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_shippingPhone_trgm_idx" ON "Order" USING GIN ("shippingPhone" gin_trgm_ops);
