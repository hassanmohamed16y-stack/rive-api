-- RIV-REV-010: supports keyset pagination of WhatsApp conversations and per-conversation message history.
CREATE INDEX "WhatsAppMessage_recipient_createdAt_idx" ON "WhatsAppMessage"("recipient", "createdAt");
