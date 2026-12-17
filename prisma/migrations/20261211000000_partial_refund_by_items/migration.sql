-- P2-A-003: a return can be refunded by the value of its approved items, so an order can have more
-- than one CONFIRMED refund (one per approved return). The old rule "one active refund per order"
-- counted CONFIRMED rows and so allowed exactly one refund ever.
--   * at most one IN-FLIGHT refund per order (PENDING / PROCESSING / UNKNOWN): Paymob is still called once at a time
--   * at most one CONFIRMED refund per approved return: the same return can never be refunded twice
-- The total refunded can never exceed the order total: checked under the order lock when a refund is claimed.
-- Index changes only; no data is touched. Safe to run twice.
DROP INDEX IF EXISTS "Refund_one_active_per_order";

CREATE UNIQUE INDEX IF NOT EXISTS "Refund_one_inflight_per_order" ON "Refund"("orderId")
    WHERE "status" IN ('PENDING', 'PROCESSING', 'UNKNOWN');

CREATE UNIQUE INDEX IF NOT EXISTS "Refund_one_confirmed_per_return" ON "Refund"("returnRequestId")
    WHERE "status" = 'CONFIRMED' AND "returnRequestId" IS NOT NULL;
