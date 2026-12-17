-- Return stock restore: when a return passes inspection, the goods go back on the shelf once.
-- OrderItem.restockedQuantity counts how many units of a line were already put back (never more than were sold);
-- ReturnRequest.stockRestoredAt marks the return that did it. Both are additive and default to "nothing restored".
SET lock_timeout = '5s';
ALTER TABLE "OrderItem" ADD COLUMN "restockedQuantity" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OrderItem" ADD CONSTRAINT "OrderItem_restockedQuantity_range" CHECK ("restockedQuantity" >= 0 AND "restockedQuantity" <= "quantity");
ALTER TABLE "ReturnRequest" ADD COLUMN "stockRestoredAt" TIMESTAMP(3);
