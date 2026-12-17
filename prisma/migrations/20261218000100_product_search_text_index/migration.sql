-- Trigram index on the folded text: LIKE '%term%' (3+ characters) becomes an index lookup instead of a scan of every product.
-- One statement per file on purpose: CREATE INDEX CONCURRENTLY cannot run inside a transaction block and Prisma wraps a multi-statement file in one.
-- CONCURRENTLY keeps product and checkout writes unblocked. If a build is interrupted it leaves an INVALID index: drop it (prisma/rollback) and rerun.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Product_searchText_trgm_idx" ON "Product" USING GIN ("searchText" gin_trgm_ops);
