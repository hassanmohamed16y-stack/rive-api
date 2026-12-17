-- RIV-REV-056: every claim of an AgentOutbox row stamps a fresh lease token. A worker whose lease expired (it was slow, or
-- the process stalled) can no longer overwrite the row's state: its final write only applies while the token is still its own.
ALTER TABLE "AgentOutbox" ADD COLUMN "leaseToken" TEXT;
