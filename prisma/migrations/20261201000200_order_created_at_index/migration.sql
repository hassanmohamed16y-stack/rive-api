-- Hot path: the dashboard order list sorts by createdAt DESC; without an index PostgreSQL sorted the whole table.
-- Single statement: see 20261201000000 for why.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Order_createdAt_idx" ON "Order" ("createdAt" DESC);
