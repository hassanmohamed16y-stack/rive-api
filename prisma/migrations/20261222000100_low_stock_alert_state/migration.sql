-- R3: remembers which variants already raised a "low stock" notification (additive).
CREATE TABLE "LowStockAlertState" (
    "variantId" TEXT NOT NULL,
    "alertedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stockAtAlert" INTEGER NOT NULL,

    CONSTRAINT "LowStockAlertState_pkey" PRIMARY KEY ("variantId")
);

-- AddForeignKey
ALTER TABLE "LowStockAlertState" ADD CONSTRAINT "LowStockAlertState_variantId_fkey" FOREIGN KEY ("variantId") REFERENCES "ProductVariant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Variants that are ALREADY at or below the threshold when this ships count as alerted, so the first run does not flood the owner's phone.
INSERT INTO "LowStockAlertState" ("variantId", "stockAtAlert")
SELECT v."id", v."stock" FROM "ProductVariant" v
WHERE v."stock" <= COALESCE((SELECT "lowStockThreshold" FROM "AlertSettings" WHERE "id" = 'default'), 5);
