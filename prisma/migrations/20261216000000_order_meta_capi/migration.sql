-- P5-5.6: Meta Conversions API. Additive and re-runnable: three columns on "Order" (old rows: no consent, nothing sent).
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "adsConsent" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "metaPurchaseAttemptAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "metaPurchaseSentAt" TIMESTAMP(3);
