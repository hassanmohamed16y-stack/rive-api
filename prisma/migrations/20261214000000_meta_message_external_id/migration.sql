-- P2b-S2-15: Meta message id, so a redelivered webhook event does not create a duplicate message.
-- Additive and re-runnable: a nullable column plus a unique index (old rows keep NULL, which never collides).
ALTER TABLE "MetaMessage" ADD COLUMN IF NOT EXISTS "externalId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "MetaMessage_externalId_key" ON "MetaMessage"("externalId");
