import { Prisma } from "../generated/prisma/client";

/**
 * P2-A-004: puts the pieces of an order that was refunded BEFORE it shipped back on the shelf.
 * Runs inside the refund's transaction. Every line is claimed with the same guard the returns flow
 * uses (OrderItem.restockedQuantity, CHECK 0..quantity), so a line can never be put back twice and a
 * return that already restored some pieces never double counts. Returns the pieces restored.
 */
export async function restockUnshippedOrderInTransaction(
  tx: Prisma.TransactionClient,
  orderId: string,
): Promise<Array<{ productVariantId: string; qty: number }>> {
  const lines = await tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, quantity: true, restockedQuantity: true, productVariantId: true },
  });
  const restored: Array<{ productVariantId: string; qty: number }> = [];
  for (const line of lines) {
    const qty = line.quantity - line.restockedQuantity;
    if (qty < 1) continue;
    const claimed = await tx.orderItem.updateMany({
      where: { id: line.id, restockedQuantity: line.restockedQuantity },
      data: { restockedQuantity: { increment: qty } },
    });
    if (claimed.count !== 1) continue;
    await tx.productVariant.update({ where: { id: line.productVariantId }, data: { stock: { increment: qty } } });
    restored.push({ productVariantId: line.productVariantId, qty });
  }
  return restored;
}
