-- InstaPay and Vodafone Cash transfers: the customer uploads a screenshot and the
-- owner confirms the money arrived. Card payment becomes a switch (off until a live
-- payment account exists). All changes are additive.
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'INSTAPAY';
ALTER TYPE "PaymentMethod" ADD VALUE IF NOT EXISTS 'VODAFONE_CASH';

ALTER TABLE "Order" ADD COLUMN "paymentProofUrl" TEXT;
ALTER TABLE "Order" ADD COLUMN "paymentProofAt" TIMESTAMP(3);

ALTER TABLE "SiteSettings" ADD COLUMN "cardPaymentEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SiteSettings" ADD COLUMN "instapayEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SiteSettings" ADD COLUMN "instapayAddress" TEXT;
ALTER TABLE "SiteSettings" ADD COLUMN "vodafoneCashEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SiteSettings" ADD COLUMN "vodafoneCashNumber" TEXT;
