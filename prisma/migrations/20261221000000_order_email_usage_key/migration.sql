-- Coupon "once per customer" for guests: a hash of the normalised e-mail, next to the phone check. Additive and re-runnable (old rows: NULL).
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "customerEmailKey" TEXT;
