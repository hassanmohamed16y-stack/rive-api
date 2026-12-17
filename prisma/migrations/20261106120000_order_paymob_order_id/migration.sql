-- C-01: store the Paymob order id of each payment session (Create Intention
-- "intention_order_id"), so a callback can later be bound to its order through the signed
-- obj.order.id. Additive and nullable: existing orders keep NULL (legacy sessions).
-- A nullable column without a default is a catalog-only change (no table rewrite); the unique
-- index is built over NULLs only. lock_timeout makes the migration fail fast instead of
-- queueing behind a long transaction on "Order" and blocking checkout. Nothing is changed when it
-- times out; Prisma then records it as failed, so retry with:
--   prisma migrate resolve --rolled-back 20261106120000_order_paymob_order_id && prisma migrate deploy
SET lock_timeout = '5s';

ALTER TABLE "Order" ADD COLUMN "paymobOrderId" TEXT;

CREATE UNIQUE INDEX "Order_paymobOrderId_key" ON "Order"("paymobOrderId");
