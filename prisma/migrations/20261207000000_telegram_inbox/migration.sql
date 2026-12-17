-- RIV-REV-046: inbound Telegram updates are stored BEFORE the webhook is acknowledged, so a crash or a failing handler
-- never loses an owner command. update_id is Telegram's own id: the primary key makes a redelivery a no-op.
CREATE TABLE "TelegramInboxUpdate" (
    "updateId" BIGINT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextTryAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "processedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TelegramInboxUpdate_pkey" PRIMARY KEY ("updateId")
);
CREATE INDEX "TelegramInboxUpdate_status_nextTryAt_idx" ON "TelegramInboxUpdate"("status", "nextTryAt");
CREATE INDEX "TelegramInboxUpdate_createdAt_idx" ON "TelegramInboxUpdate"("createdAt");
