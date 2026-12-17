-- P2-E-001: the guest session table no longer keeps a copy of the order's access token, and its rows follow their order.
-- Safe on existing data and safe to run twice; nothing is dropped:
--  1. "token" may be empty, and the copies already stored are erased (the order row still holds its own token);
--  2. rows whose order no longer exists are removed (they can never be opened again), then a foreign key
--     to "Order" is added so that deleting an order deletes its session rows.
ALTER TABLE "GuestSessionEntry" ALTER COLUMN "token" DROP NOT NULL;
UPDATE "GuestSessionEntry" SET "token" = NULL WHERE "token" IS NOT NULL;

DELETE FROM "GuestSessionEntry" g WHERE NOT EXISTS (SELECT 1 FROM "Order" o WHERE o."id" = g."orderId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GuestSessionEntry_orderId_fkey') THEN
    ALTER TABLE "GuestSessionEntry" ADD CONSTRAINT "GuestSessionEntry_orderId_fkey"
      FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
