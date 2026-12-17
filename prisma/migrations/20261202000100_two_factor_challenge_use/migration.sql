-- RIV-REV-017: a 2FA challenge token (JWT with a jti) can be exchanged for a login exactly once. The jti of every
-- challenge that completed a login is stored here; the primary key makes a second use fail atomically.
CREATE TABLE "TwoFactorChallengeUse" (
    "jti" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TwoFactorChallengeUse_pkey" PRIMARY KEY ("jti")
);
CREATE INDEX "TwoFactorChallengeUse_expiresAt_idx" ON "TwoFactorChallengeUse"("expiresAt");
