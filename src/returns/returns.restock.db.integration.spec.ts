import { ProductStatus, Size } from "../generated/prisma/client";
import { ReturnsService } from "./returns.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** A6 on a real PostgreSQL: the goods of a return that passed inspection go back on the shelf exactly once, even under races. */
describeWithDatabase("ReturnsService restock after inspection (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new ReturnsService(prisma as never, { record: jest.fn() } as never);
  const tag = `rs${Date.now()}`;
  let categoryId = "";
  let productId = "";
  let variantId = "";
  const orderIds: string[] = [];

  const note = "Checked: tags on, unworn";
  const stock = async () => (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).stock;

  async function deliveredOrder(quantity = 3) {
    const order = await prisma.order.create({
      data: {
        orderNumber: `RIV-${tag}-${orderIds.length}`,
        totalAmount: 100,
        status: "DELIVERED",
        items: { create: [{ productVariantId: variantId, quantity, unitPrice: 10, totalPrice: 10 * quantity }] },
      },
    });
    orderIds.push(order.id);
    return order.id;
  }
  const receivedReturn = (orderId: string, extra: Record<string, unknown> = {}) =>
    prisma.returnRequest.create({
      data: { orderId, type: "RETURN", reason: "size", status: "RECEIVED", receivedAt: new Date(), ...extra },
    });
  // RIV-REV-024: stock goes back at APPROVAL, so these fixtures start from an inspected (PASSED) return.
  const inspectedReturn = (orderId: string, extra: Record<string, unknown> = {}) =>
    receivedReturn(orderId, { status: "INSPECTED", inspectedAt: new Date(), inspectionResult: "PASSED", ...extra });
  const approve = (id: string) => service.transition(id, "approve", { note: "Approved after inspection" }, undefined);

  beforeAll(async () => {
    await prisma.$connect();
    categoryId = (await prisma.category.create({ data: { name: `Restock ${tag}`, slug: `restock-${tag}` } })).id;
    productId = (
      await prisma.product.create({
        data: {
          name: "Restock product",
          slug: `restock-p-${tag}`,
          categoryId,
          price: 10,
          status: ProductStatus.ACTIVE,
        },
      })
    ).id;
    variantId = (
      await prisma.productVariant.create({ data: { productId, sku: `RS-${tag}`, size: Size.M, price: 10, stock: 10 } })
    ).id;
  });

  afterAll(async () => {
    await prisma.returnRequest.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.$disconnect();
  });

  it("two simultaneous approvals of one return: one wins, stock rises once", async () => {
    const before = await stock();
    const orderId = await deliveredOrder(3);
    const ret = await inspectedReturn(orderId);
    const results = await Promise.allSettled([approve(ret.id), approve(ret.id), approve(ret.id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await stock()).toBe(before + 3);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    expect(item.restockedQuantity).toBe(3);
    expect((await prisma.returnRequest.findUniqueOrThrow({ where: { id: ret.id } })).stockRestoredAt).not.toBeNull();
    const audits = await prisma.auditLog.count({ where: { action: "return.stock_restored", entityId: orderId } });
    expect(audits).toBe(1);
  });

  it("a second return of the same order restores nothing more (never more than was sold)", async () => {
    const orderId = await deliveredOrder(2);
    const first = await inspectedReturn(orderId);
    await approve(first.id);
    const afterFirst = await stock();
    await prisma.returnRequest.update({ where: { id: first.id }, data: { status: "CLOSED" } });
    const second = await inspectedReturn(orderId);
    await approve(second.id);
    expect(await stock()).toBe(afterFirst);
    expect((await prisma.orderItem.findFirstOrThrow({ where: { orderId } })).restockedQuantity).toBe(2);
  });

  it("a FAILED inspection restores nothing, and the database refuses restockedQuantity above what was sold", async () => {
    const before = await stock();
    const orderId = await deliveredOrder(1);
    const ret = await receivedReturn(orderId);
    await service.transition(ret.id, "inspect", { result: "FAILED", note }, undefined);
    expect(await stock()).toBe(before);
    await expect(prisma.orderItem.updateMany({ where: { orderId }, data: { restockedQuantity: 2 } })).rejects.toThrow();
  });

  it("only the listed items return: a partial return puts back only its quantity", async () => {
    const before = await stock();
    const orderId = await deliveredOrder(4);
    const sku = (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantId } })).sku;
    const ret = await inspectedReturn(orderId, { items: [{ sku, qty: 1 }] });
    await approve(ret.id);
    expect(await stock()).toBe(before + 1);
  });

  it("RIV-REV-024: PASSED inspection alone restores nothing, and a return rejected after it never adds stock", async () => {
    const before = await stock();
    const orderId = await deliveredOrder(2);
    const ret = await receivedReturn(orderId);
    await service.transition(ret.id, "inspect", { result: "PASSED", note }, undefined);
    expect(await stock()).toBe(before);
    await service.transition(ret.id, "reject", { note: "Rejected: used item" }, undefined);
    expect(await stock()).toBe(before);
    expect((await prisma.orderItem.findFirstOrThrow({ where: { orderId } })).restockedQuantity).toBe(0);
    expect((await prisma.returnRequest.findUniqueOrThrow({ where: { id: ret.id } })).stockRestoredAt).toBeNull();
  });
});
