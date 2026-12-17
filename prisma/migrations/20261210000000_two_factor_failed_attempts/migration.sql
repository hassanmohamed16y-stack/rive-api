-- P2-B-001: a separate counter for wrong second-factor attempts that a correct password does NOT reset.
-- Additive and safe to run twice: one new column with a default, no data touched.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "twoFactorFailedAttempts" INTEGER NOT NULL DEFAULT 0;
