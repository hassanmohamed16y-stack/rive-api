-- Leading indexes for foreign keys that had none (joins, cascades and "who changed this" lookups no longer scan the table).
-- Plain CREATE INDEX (these tables are small; the one large table, "Order", has its own single-statement CONCURRENTLY migration next).
-- IF NOT EXISTS makes the file safe to run twice.
CREATE INDEX IF NOT EXISTS "GuestSessionEntry_orderId_idx" ON "GuestSessionEntry" ("orderId");
CREATE INDEX IF NOT EXISTS "Review_customerId_idx" ON "Review" ("customerId");
CREATE INDEX IF NOT EXISTS "WishlistItem_productId_idx" ON "WishlistItem" ("productId");
CREATE INDEX IF NOT EXISTS "Refund_requestedById_idx" ON "Refund" ("requestedById");
CREATE INDEX IF NOT EXISTS "PendingApproval_resolvedByUserId_idx" ON "PendingApproval" ("resolvedByUserId");
CREATE INDEX IF NOT EXISTS "Category_createdById_idx" ON "Category" ("createdById");
CREATE INDEX IF NOT EXISTS "Category_updatedById_idx" ON "Category" ("updatedById");
CREATE INDEX IF NOT EXISTS "Product_createdById_idx" ON "Product" ("createdById");
CREATE INDEX IF NOT EXISTS "Product_updatedById_idx" ON "Product" ("updatedById");
