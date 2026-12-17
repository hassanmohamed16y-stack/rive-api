import { OrderStatus, PaymentStatus, UserRole } from "../generated/prisma/client";
import { queryCustomerIdsByTier } from "./customer-tier-query";
import { CustomerTier, calculateCustomerTier, customerTotalSpent } from "./customers.constants";
import { CustomersService } from "./customers.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-003 on real PostgreSQL: the SQL tier filter agrees with calculateCustomerTier(customerTotalSpent(...)) and pages correctly. */
describeWithDatabase("customer tier in the database (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const tag = `ct${Date.now()}`;
  const userIds: string[] = [];
  const orderIds: string[] = [];
  type Spec = {
    key: string;
    orders: Array<{ amount: string; paymentStatus: PaymentStatus; status: OrderStatus; refundCents?: number }>;
  };
  const specs: Spec[] = [
    {
      key: "vipPaid",
      orders: [{ amount: "10000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED }],
    },
    {
      key: "vipSplit",
      orders: [
        { amount: "6000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.SHIPPED },
        { amount: "4000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.DELIVERED },
      ],
    },
    {
      key: "justBelowVip",
      orders: [{ amount: "9999.99", paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED }],
    },
    {
      key: "regular",
      orders: [{ amount: "2000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED }],
    },
    {
      key: "justBelowRegular",
      orders: [{ amount: "1999.99", paymentStatus: PaymentStatus.PAID, status: OrderStatus.CONFIRMED }],
    },
    {
      key: "unpaidHuge",
      orders: [{ amount: "50000.00", paymentStatus: PaymentStatus.PENDING, status: OrderStatus.PENDING }],
    },
    {
      // P4-NEW-6: delivered but not paid (cash not collected) is NOT money spent any more
      key: "deliveredNotCollected",
      orders: [{ amount: "3000.00", paymentStatus: PaymentStatus.PENDING, status: OrderStatus.DELIVERED }],
    },
    // P4-NEW-6: a cancelled order settled as paid by hand is held money, not spent
    {
      key: "cancelledPaid",
      orders: [{ amount: "12000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.CANCELLED }],
    },
    // P4-NEW-6: a confirmed partial refund comes off: 10000 - 3000 = 7000 (REGULAR, not VIP)
    {
      key: "partiallyRefunded",
      orders: [
        { amount: "10000.00", paymentStatus: PaymentStatus.PAID, status: OrderStatus.DELIVERED, refundCents: 300000 },
      ],
    },
    { key: "noOrders", orders: [] },
  ];
  const idOf: Record<string, string> = {};

  beforeAll(async () => {
    await prisma.$connect();
    for (const sp of specs) {
      const u = await prisma.user.create({
        data: {
          email: `${sp.key}-${tag}@example.test`,
          fullName: `Tier ${sp.key} ${tag}`,
          passwordHash: "x",
          role: UserRole.CUSTOMER,
        },
      });
      userIds.push(u.id);
      idOf[sp.key] = u.id;
      let n = 0;
      for (const o of sp.orders) {
        const ord = await prisma.order.create({
          data: {
            orderNumber: `RIV-${tag}-${sp.key}-${n++}`,
            totalAmount: o.amount,
            paymentStatus: o.paymentStatus,
            status: o.status,
            userId: u.id,
          },
        });
        orderIds.push(ord.id);
        if (o.refundCents) {
          await prisma.refund.create({
            data: {
              orderId: ord.id,
              status: "CONFIRMED",
              amountCents: o.refundCents,
              paymobTransactionId: `tx-${tag}-${sp.key}`,
              idempotencyKey: `${tag}-${sp.key}`,
            },
          });
        }
      }
    }
  });
  afterAll(async () => {
    await prisma.refund.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });

  const expectedTier = (sp: Spec): CustomerTier =>
    calculateCustomerTier(
      customerTotalSpent(
        sp.orders.map((o) => ({
          totalAmount: o.amount,
          paymentStatus: o.paymentStatus,
          status: o.status,
          refunds: o.refundCents ? [{ amountCents: o.refundCents }] : [],
        })),
      ),
    );

  it("for every tier the SQL result equals the TypeScript definition (boundaries, unpaid, delivered-not-collected, cancelled-but-paid, partial refund, no orders)", async () => {
    for (const tier of ["VIP", "REGULAR", "NEW"] as const) {
      const { ids, total } = await queryCustomerIdsByTier(prisma, { tier, search: tag, skip: 0, take: 100 });
      const expected = specs.filter((sp) => expectedTier(sp) === tier).map((sp) => idOf[sp.key]);
      expect([...ids].sort()).toEqual([...expected].sort());
      expect(total).toBe(expected.length);
    }
  });

  it("paging happens in the database: page 2 of VIP/REGULAR/NEW customers, with a stable order and the right total", async () => {
    const all = await queryCustomerIdsByTier(prisma, { tier: "NEW", search: tag, skip: 0, take: 100 });
    const p1 = await queryCustomerIdsByTier(prisma, { tier: "NEW", search: tag, skip: 0, take: 2 });
    const p2 = await queryCustomerIdsByTier(prisma, { tier: "NEW", search: tag, skip: 2, take: 2 });
    expect(p1.total).toBe(all.total);
    expect([...p1.ids, ...p2.ids]).toEqual(all.ids.slice(0, 4));
  });

  it("CustomersService.findAll({ tier }) returns the same customers with their metrics", async () => {
    const service = new CustomersService(prisma as never, { record: jest.fn() } as never, {} as never);
    const res = await service.findAll({ tier: "VIP", search: tag, page: 1, limit: 10 } as never);
    expect(res.data.map((c) => c.id).sort()).toEqual([idOf.vipPaid, idOf.vipSplit].sort());
    expect(res.data.every((c) => c.tier === "VIP")).toBe(true);
    expect(res.meta.total).toBe(2);
  });

  it("a search containing LIKE wildcards is matched literally", async () => {
    const r = await queryCustomerIdsByTier(prisma, { tier: "NEW", search: "%", skip: 0, take: 10 });
    expect(r.ids).toEqual([]);
  });
});
