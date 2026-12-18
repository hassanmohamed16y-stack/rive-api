-- Rollback for migration 20261224000000_foreign_key_indexes (manual, owner-run only).
-- Data loss: none (indexes hold no data of their own; the affected joins and cascades only get slower).
SET lock_timeout = '5s';
BEGIN;
DROP INDEX IF EXISTS "GuestSessionEntry_orderId_idx";
DROP INDEX IF EXISTS "Review_customerId_idx";
DROP INDEX IF EXISTS "WishlistItem_productId_idx";
DROP INDEX IF EXISTS "Refund_requestedById_idx";
DROP INDEX IF EXISTS "PendingApproval_resolvedByUserId_idx";
DROP INDEX IF EXISTS "Category_createdById_idx";
DROP INDEX IF EXISTS "Category_updatedById_idx";
DROP INDEX IF EXISTS "Product_createdById_idx";
DROP INDEX IF EXISTS "Product_updatedById_idx";
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261224000000_foreign_key_indexes';
COMMIT;
