-- RIV-REV-090: server-side guest order-access sessions (additive: one new table, nothing existing is touched).
CREATE TABLE "GuestSessionEntry" (
    "id" TEXT NOT NULL,
    "sessionHash" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "GuestSessionEntry_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "GuestSessionEntry_sessionHash_orderNumber_key" ON "GuestSessionEntry"("sessionHash", "orderNumber");
CREATE INDEX "GuestSessionEntry_sessionHash_createdAt_idx" ON "GuestSessionEntry"("sessionHash", "createdAt");
CREATE INDEX "GuestSessionEntry_expiresAt_idx" ON "GuestSessionEntry"("expiresAt");
