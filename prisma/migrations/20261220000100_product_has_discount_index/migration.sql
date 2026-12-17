-- Partial index: only the discounted, live products are indexed (a small set), so the "on sale" list never scans the catalogue.
-- One statement per file on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block and Prisma wraps a multi-statement file in one.
-- If a build is interrupted it leaves an INVALID index: drop it (prisma/rollback) and rerun.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Product_hasDiscount_live_idx" ON "Product" ("displayOrder", "createdAt") WHERE "hasDiscount" AND "deletedAt" IS NULL;
