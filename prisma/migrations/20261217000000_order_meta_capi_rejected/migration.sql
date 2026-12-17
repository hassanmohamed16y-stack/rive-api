-- P5-5.6: an order Meta refused for good is marked so it is never sent again. Additive and re-runnable (old rows: NULL).
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "metaPurchaseRejectedAt" TIMESTAMP(3);
