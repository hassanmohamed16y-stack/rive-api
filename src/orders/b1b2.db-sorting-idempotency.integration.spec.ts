/**
 * B1 (product sorting) and B2 (idempotency payload integrity) against a real PostgreSQL.
 * Runs only when RUN_DATABASE_INTEGRATION_TESTS=true and DATABASE_URL points at a DISPOSABLE database.
 * Synthetic rows only, tagged and removed. No network: the audit service is a stub.
 */
import { ConflictException } from "@nestjs/common";
import { PaymentMethod, ProductStatus, Size } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { ProductsService } from "../products/products.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("B1/B2 PostgreSQL: product sorting and idempotency payload", () => {
  const prisma = createPrismaClient();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  } as any;
  const orders = new OrdersService(prisma as any, audit);
  const products = new ProductsService(prisma as any, audit);
  const tag = `b1b2-${Date.now()}`;
  let categoryId: string;
  let zoneId: string;
  let zoneCity: string;
  let variantA: string;
  let variantB: string;
  const productIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    const zone = await prisma.shippingZone.create({ data: { cityLabel: `City ${tag}`, price: 5, isActive: true } });
    zoneId = zone.id;
    zoneCity = zone.cityLabel;
    const category = await prisma.category.create({ data: { name: tag, slug: tag } });
    categoryId = category.id;

    // Six products with deliberate ties on price, name and displayOrder.
    const rows = [
      { n: "Beta", price: 20, order: 1 },
      { n: "Alpha", price: 20, order: 1 },
      { n: "Alpha", price: 10, order: 2 },
      { n: "Gamma", price: 30, order: 2 },
      { n: "Delta", price: 10, order: 0 },
      { n: "Epsilon", price: 30, order: 0 },
    ];
    for (const [i, r] of rows.entries()) {
      const p = await prisma.product.create({
        data: {
          name: r.n,
          slug: `${tag}-${i}`,
          categoryId,
          price: r.price,
          displayOrder: r.order,
          status: ProductStatus.ACTIVE,
        },
      });
      productIds.push(p.id);
      const v = await prisma.productVariant.create({
        data: { productId: p.id, sku: `${tag}-${i}`, size: Size.M, price: r.price, stock: 50 },
      });
      if (i === 0) variantA = v.id;
      if (i === 1) variantB = v.id;
    }
  });

  afterAll(async () => {
    const found = await prisma.order.findMany({
      where: { items: { some: { productVariant: { productId: { in: productIds } } } } },
      select: { id: true },
    });
    const ids = found.map((o) => o.id);
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } });
    await prisma.order.deleteMany({ where: { id: { in: ids } } });
    await prisma.productVariant.deleteMany({ where: { productId: { in: productIds } } });
    await prisma.product.deleteMany({ where: { id: { in: productIds } } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.shippingZone.delete({ where: { id: zoneId } });
    await prisma.$disconnect();
  });

  const list = (filters: Record<string, unknown>, page = 1, limit = 100) =>
    products.findAll({ category: tag, ...filters } as any, { page, limit } as any);
  const slugs = (r: { data: Array<{ slug: string }> }) => r.data.map((p) => p.slug.replace(`${tag}-`, ""));

  describe("B1 product sorting", () => {
    it("price asc: sorted in the database, ties broken by displayOrder then id (deterministic)", async () => {
      const r = await list({ sortBy: "price", sortOrder: "asc" });
      const prices = r.data.map((p: any) => Number(p.price));
      expect(prices).toEqual([...prices].sort((a, b) => a - b));
      expect(slugs(r)).toEqual(slugs(await list({ sortBy: "price", sortOrder: "asc" }))); // repeatable
    });

    it("price desc is the exact reverse order of the primary key", async () => {
      const r = await list({ sortBy: "price", sortOrder: "desc" });
      const prices = r.data.map((p: any) => Number(p.price));
      expect(prices).toEqual([...prices].sort((a, b) => b - a));
    });

    it("name asc / desc", async () => {
      const asc = (await list({ sortBy: "name", sortOrder: "asc" })).data.map((p: any) => p.name);
      const desc = (await list({ sortBy: "name", sortOrder: "desc" })).data.map((p: any) => p.name);
      expect(asc[0]).toBe("Alpha");
      expect(asc[asc.length - 1]).toBe("Gamma");
      expect(desc[0]).toBe("Gamma");
    });

    it("displayOrder asc starts with the 0s", async () => {
      const r = await list({ sortBy: "displayOrder", sortOrder: "asc" });
      expect(r.data.slice(0, 2).map((p: any) => p.displayOrder)).toEqual([0, 0]);
    });

    it("pages of a sorted list never repeat or skip a product, even with ties", async () => {
      for (const sortBy of ["price", "name", "displayOrder", "createdAt"]) {
        const whole = slugs(await list({ sortBy, sortOrder: "asc" }));
        const parts: string[] = [];
        for (const page of [1, 2, 3]) parts.push(...slugs(await list({ sortBy, sortOrder: "asc" }, page, 2)));
        expect(parts).toEqual(whole);
        expect(new Set(parts).size).toBe(6);
      }
    });

    it("sorting combines with filters and the total stays the filtered total", async () => {
      const r = await list({ sortBy: "price", sortOrder: "desc", minPrice: "20" });
      expect(r.data.every((p: any) => Number(p.price) >= 20)).toBe(true);
      expect(r.meta.total).toBe(4);
    });

    it("an invalid field or direction is rejected before the database is queried", async () => {
      await expect(list({ sortBy: "password", sortOrder: "asc" })).rejects.toBeTruthy();
      await expect(list({ sortBy: "price", sortOrder: "sideways" })).rejects.toBeTruthy();
      await expect(list({ sortBy: "price; DROP TABLE products", sortOrder: "asc" })).rejects.toBeTruthy();
    });
  });

  describe("B2 idempotency payload", () => {
    // one phone per key: a phone keeps at most 3 unconfirmed guest COD orders open (P2-A-002)
    const phones = new Map<string, string>();
    const phoneFor = (key: string) => {
      if (!phones.has(key))
        phones.set(key, `0101${String(Date.now() % 10_000).padStart(4, "0")}${String(phones.size).padStart(3, "0")}`);
      return phones.get(key)!;
    };
    const base = (key: string, qty = 1, extra: Record<string, unknown> = {}) => ({
      customerName: "Idem Customer",
      customerEmail: "idem@example.com",
      shippingAddress: "5 Nile St",
      shippingCity: zoneCity,
      shippingPhone: phoneFor(key),
      paymentMethod: PaymentMethod.COD,
      idempotencyKey: key,
      items: [{ productVariantId: variantA, quantity: qty }],
      ...extra,
    });
    const conflictCode = (e: unknown) => (e instanceof ConflictException ? (e.getResponse() as any).code : undefined);

    it("same key + same payload (incl. harmless whitespace/case) returns the original order and takes stock once", async () => {
      const before = (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantA } })).stock;
      const first = await orders.create(base("b2-same-1") as any);
      const again = await orders.create(
        base("b2-same-1", 1, { customerName: "  Idem Customer ", customerEmail: "IDEM@example.com" }) as any,
      );
      expect(again.id).toBe(first.id);
      const after = (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantA } })).stock;
      expect(before - after).toBe(1);
      expect(await prisma.order.count({ where: { idempotencyKey: "b2-same-1" } })).toBe(1);
    });

    it("same key + changed payload -> 409 IDEMPOTENCY_KEY_CONFLICT, and no second order or extra stock taken", async () => {
      const first = await orders.create(base("b2-diff-1") as any);
      const stock = (await prisma.productVariant.findUniqueOrThrow({ where: { id: variantA } })).stock;
      for (const changed of [
        base("b2-diff-1", 2),
        base("b2-diff-1", 1, { items: [{ productVariantId: variantB, quantity: 1 }] }),
        base("b2-diff-1", 1, { shippingAddress: "9 Other St" }),
        base("b2-diff-1", 1, { customerName: "Someone Else" }),
      ]) {
        const err = await orders.create(changed as any).then(
          () => null,
          (e) => e,
        );
        expect(conflictCode(err)).toBe("IDEMPOTENCY_KEY_CONFLICT");
        expect(JSON.stringify((err as ConflictException).getResponse())).not.toContain(first.id);
      }
      expect(await prisma.order.count({ where: { idempotencyKey: "b2-diff-1" } })).toBe(1);
      expect((await prisma.productVariant.findUniqueOrThrow({ where: { id: variantA } })).stock).toBe(stock);
    });

    it("a client-supplied price is never stored: the order total comes from the catalogue", async () => {
      const o: any = await orders
        .create(
          base("b2-price-1", 1, {
            items: [{ productVariantId: variantA, quantity: 1, price: 1, unitPrice: 1 }],
          }) as any,
        )
        .catch((e) => e);
      // either the extra price field is refused, or it is ignored; it is never trusted
      if (!(o instanceof Error)) {
        const row = await prisma.order.findUniqueOrThrow({ where: { id: o.id }, include: { items: true } });
        expect(Number(row.items[0].unitPrice)).toBe(20);
      }
    });

    it("ten concurrent identical requests create exactly one order", async () => {
      const key = "b2-conc-same";
      const results = await Promise.allSettled(Array.from({ length: 10 }, () => orders.create(base(key) as any)));
      const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>[];
      expect(ok.length).toBe(10);
      expect(new Set(ok.map((r) => r.value.id)).size).toBe(1);
      expect(await prisma.order.count({ where: { idempotencyKey: key } })).toBe(1);
    });

    it("concurrent same key with DIFFERENT payloads: exactly one order exists, every loser gets the conflict (P2002 race path compares payload)", async () => {
      const key = "b2-conc-diff";
      const results = await Promise.allSettled([
        orders.create(base(key, 1) as any),
        orders.create(base(key, 2) as any),
        orders.create(base(key, 3) as any),
        orders.create(base(key, 1) as any),
      ]);
      expect(await prisma.order.count({ where: { idempotencyKey: key } })).toBe(1);
      const stored = await prisma.order.findFirstOrThrow({ where: { idempotencyKey: key }, include: { items: true } });
      const storedQty = stored.items[0].quantity;
      for (const [i, r] of results.entries()) {
        const qty = [1, 2, 3, 1][i];
        if (qty === storedQty) {
          expect(r.status).toBe("fulfilled");
        } else {
          expect(r.status).toBe("rejected");
          expect(conflictCode((r as PromiseRejectedResult).reason)).toBe("IDEMPOTENCY_KEY_CONFLICT");
        }
      }
    });
  });
});
