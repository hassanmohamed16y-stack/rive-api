-- Meta (Facebook/Instagram) Pixel ID shown to the storefront so ads can count visits and
-- purchases. Additive, empty by default (no pixel loads until the owner fills it in).
ALTER TABLE "SiteSettings" ADD COLUMN "metaPixelId" TEXT;
