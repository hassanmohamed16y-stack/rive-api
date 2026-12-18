-- Leading index for "Order"."updatedById". Single statement: see 20261201000000 for why (CONCURRENTLY cannot run in a transaction).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_updatedById_idx" ON "Order" ("updatedById");
