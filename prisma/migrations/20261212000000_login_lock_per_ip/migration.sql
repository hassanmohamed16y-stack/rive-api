-- P2-B-003 / P3-NEW-1: wrong passwords are counted and locked per (account, caller address), so a
-- stranger cannot lock an owner out from his own address. Additive and safe to run twice:
-- one new table, no existing data touched. The address is stored only as a SHA-256 hash.
CREATE TABLE IF NOT EXISTS "LoginLock" (
    "userId" TEXT NOT NULL,
    "ipKey" TEXT NOT NULL,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LoginLock_pkey" PRIMARY KEY ("userId","ipKey")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LoginLock_userId_fkey') THEN
    ALTER TABLE "LoginLock" ADD CONSTRAINT "LoginLock_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
