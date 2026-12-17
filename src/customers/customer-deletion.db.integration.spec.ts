/**
 * RIV-REV-080/081/082/083/085/086 on REAL PostgreSQL: one customer-erasure policy, atomic request transitions,
 * order creation serialised against erasure, one pending request per user, deleted accounts stay deleted.
 * Races are made deterministic with held transactions + lock-wait polling (pg_stat_activity), never with sleeps.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { OrderStatus, ProductStatus, Size } from "../generated/prisma/client";
import { OrdersService } from "../orders/orders.service";
import { CustomersService } from "./customers.service";
import { anonymizeCustomer, assertCustomerMayBeErased, assertCustomerMayPlaceOrder } from "./customer-deletion-policy";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("customer erasure policy (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const audit = {
    record: jest.fn().mockResolvedValue(undefined),
    recordStrict: jest.fn().mockResolvedValue(undefined),
  };
  const customers = new CustomersService(prisma as never, audit as never, { sendEmail: jest.fn() } as never);
  const orders = new OrdersService(prisma as never, audit as never);
  const tag = `del${Date.now()}`;
  const userIds: string[] = [];
  let zoneId = "";
  let categoryId = "";
  let productId = "";
  let variantId = "";

  async function mkUser(label: string) {
    const u = await prisma.user.create({
      data: { email: `${tag}-${label}@example.test`, fullName: `C ${label}`, passwordHash: "x", role: "CUSTOMER" },
    });
    userIds.push(u.id);
    return u.id;
  }
  async function mkOrder(userId: string, status: OrderStatus, n: string) {
    return prisma.order.create({
      data: {
        orderNumber: `${tag}-${n}`,
        userId,
        status,
        customerName: "Real Name",
        customerEmail: "real@example.test",
        shippingAddress: "1 Real Street",
        shippingPhone: "+201000000000",
        shippingCity: "Cairo",
        subtotal: 10,
        totalAmount: 10,
      },
    });
  }
  const mkRequest = (userId: string) => prisma.dataDeletionRequest.create({ data: { userId, status: "PENDING" } });

  /** Resolves once some other backend is waiting on a lock (deterministic: polls, no fixed sleep). */
  async function waitForLockWaiter(timeoutMs = 10_000) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const rows = await prisma.$queryRaw<
        Array<{ n: bigint }>
      >`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
      if (Number(rows[0].n) > 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("no backend ever waited on a lock");
  }
  function gate() {
    let open!: () => void;
    const promise = new Promise<void>((r) => (open = r));
    return { promise, open };
  }
  const isAnonymised = async (id: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id } })).deletedAt !== null;

  beforeAll(async () => {
    await prisma.$connect();
    process.env.PAYMOB_CARD_PAYMENTS_ENABLED = "false";
    await prisma.siteSettings.upsert({
      where: { id: "default" },
      update: { codEnabled: true },
      create: { id: "default", codEnabled: true },
    });
    zoneId = (await prisma.shippingZone.create({ data: { cityLabel: `Del City ${tag}`, price: 5, isActive: true } }))
      .id;
    categoryId = (await prisma.category.create({ data: { name: `Del ${tag}`, slug: `del-${tag}` } })).id;
    productId = (
      await prisma.product.create({
        data: { name: "Del product", slug: `del-prod-${tag}`, categoryId, price: 10, status: ProductStatus.ACTIVE },
      })
    ).id;
    variantId = (
      await prisma.productVariant.create({
        data: { productId, sku: `DEL-${tag}`, size: Size.S, price: 10, stock: 1000 },
      })
    ).id;
  });

  afterAll(async () => {
    const os = await prisma.order.findMany({
      where: { OR: [{ userId: { in: userIds } }, { orderNumber: { startsWith: tag } }] },
      select: { id: true },
    });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: os.map((o) => o.id) } } });
    await prisma.order.deleteMany({ where: { id: { in: os.map((o) => o.id) } } });
    await prisma.dataDeletionRequest.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.productVariant.deleteMany({ where: { productId } });
    await prisma.product.delete({ where: { id: productId } });
    await prisma.category.delete({ where: { id: categoryId } });
    await prisma.shippingZone.delete({ where: { id: zoneId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });
  beforeEach(() => jest.clearAllMocks());

  describe("080/085: one eligibility rule for direct deletion and approval", () => {
    it.each(["PENDING", "CONFIRMED", "PROCESSING", "PAID", "SHIPPED"] as const)(
      "direct deletion AND approval are refused while an order is %s; nothing is anonymised",
      async (status) => {
        const u = await mkUser(`blk-${status}`);
        const o = await mkOrder(u, status, `blk-${status}`);
        await expect(customers.deleteCustomer(u, "admin")).rejects.toBeInstanceOf(BadRequestException);
        const req = await mkRequest(u);
        await expect(customers.approveDeletionRequest(req.id, "admin")).rejects.toBeInstanceOf(BadRequestException);
        expect(await isAnonymised(u)).toBe(false);
        const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
        expect(after).toMatchObject({
          shippingAddress: "1 Real Street",
          shippingPhone: "+201000000000",
          customerName: "Real Name",
        });
        expect((await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("PENDING"); // the claim rolled back
        expect(audit.record).not.toHaveBeenCalled();
      },
    );

    it.each(["DELIVERED", "CANCELLED", "REFUNDED", "EXPIRED"] as const)(
      "a customer whose only order is %s can be deleted: personal data blanked, order and audit kept",
      async (status) => {
        const u = await mkUser(`ok-${status}`);
        const o = await mkOrder(u, status, `ok-${status}`);
        await customers.deleteCustomer(u, "admin");
        expect(await isAnonymised(u)).toBe(true);
        const after = await prisma.order.findUniqueOrThrow({ where: { id: o.id } });
        expect(after).toMatchObject({
          shippingAddress: "Anonymized Address",
          shippingPhone: null,
          customerName: "Anonymized Customer",
          status,
        });
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "customer.delete", entityId: u }));
      },
    );
  });

  describe("081: atomic approve / reject", () => {
    async function race(ops: Array<"approve" | "reject">) {
      const u = await mkUser(`race-${Math.random().toString(36).slice(2, 7)}`);
      const req = await mkRequest(u);
      const run = (op: "approve" | "reject") =>
        op === "approve"
          ? customers.approveDeletionRequest(req.id, "a")
          : customers.rejectDeletionRequest(req.id, { adminNotes: "no" }, "a");
      const results = await Promise.allSettled(ops.map(run));
      const final = await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: req.id } });
      return { u, results, final, ok: results.filter((r) => r.status === "fulfilled").length };
    }
    it.each([
      [["approve", "reject"]],
      [["reject", "approve"]],
      [["approve", "approve"]],
      [["reject", "reject"]],
      [["approve", "approve", "reject", "reject"]],
    ] as Array<[Array<"approve" | "reject">]>)(
      "%j: exactly one transition wins, the rest get 409, state and anonymisation agree, one audit entry",
      async (ops) => {
        for (let round = 0; round < 5; round++) {
          audit.record.mockClear();
          const { u, results, final, ok } = await race(ops);
          expect(ok).toBe(1);
          for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConflictException);
          expect(["APPROVED", "REJECTED"]).toContain(final.status);
          expect(await isAnonymised(u)).toBe(final.status === "APPROVED"); // a rejected request never anonymises
          const recorded = audit.record.mock.calls
            .map((c) => c[0].action)
            .filter((a: string) => a.startsWith("customer.data_deletion."));
          expect(recorded).toEqual([
            final.status === "APPROVED" ? "customer.data_deletion.approve" : "customer.data_deletion.reject",
          ]);
        }
      },
    );
  });

  describe("082: order creation vs erasure approval", () => {
    const orderDto = (userEmail: string) => ({
      customerName: "Race",
      customerEmail: userEmail,
      shippingAddress: "9 Race Street",
      shippingCity: `Del City ${tag}`,
      shippingPhone: "01000000001",
      paymentMethod: "COD" as const,
      items: [{ productVariantId: variantId, quantity: 1 }],
    });

    it("order WINS: it holds the customer lock; the approval waits, then sees the order and refuses", async () => {
      const u = await mkUser("race-order-first");
      const req = await mkRequest(u);
      const holding = gate();
      const locked = gate();
      const writer = prisma.$transaction(async (tx) => {
        await assertCustomerMayPlaceOrder(tx, u); // same first step as OrdersService.create
        await tx.order.create({
          data: {
            orderNumber: `${tag}-w1`,
            userId: u,
            status: "PENDING",
            customerName: "x",
            shippingAddress: "a",
            subtotal: 1,
            totalAmount: 1,
          },
        });
        locked.open();
        await holding.promise;
      });
      await locked.promise;
      const approval = customers.approveDeletionRequest(req.id, "a");
      const settled = approval.then(
        () => "ok",
        (e: unknown) => e,
      );
      await waitForLockWaiter(); // approval is provably blocked behind the order's customer lock
      holding.open();
      await writer;
      expect(await settled).toBeInstanceOf(BadRequestException);
      expect(await isAnonymised(u)).toBe(false);
      expect((await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: req.id } })).status).toBe("PENDING");
    });

    it("deletion WINS: erasure holds the customer lock; the order waits, then is refused and nothing is inserted", async () => {
      const u = await mkUser("race-del-first");
      const holding = gate();
      const locked = gate();
      const eraser = prisma.$transaction(async (tx) => {
        await assertCustomerMayBeErased(tx, u);
        await anonymizeCustomer(tx, u);
        locked.open();
        await holding.promise;
      });
      await locked.promise;
      const creating = orders.create(orderDto("race@example.test") as never, u).then(
        () => "created",
        (e: unknown) => e,
      );
      await waitForLockWaiter();
      holding.open();
      await eraser;
      const outcome = await creating;
      expect(outcome).toBeInstanceOf(BadRequestException);
      expect(await prisma.order.count({ where: { userId: u } })).toBe(0); // no order after anonymisation
    });

    it("an inactive, blocked or deleted account cannot create an order even with a still-valid token", async () => {
      for (const [label, data] of [
        ["blocked", { isBlocked: true }],
        ["inactive", { isActive: false }],
      ] as const) {
        const u = await mkUser(`acct-${label}`);
        await prisma.user.update({ where: { id: u }, data });
        await expect(orders.create(orderDto("x@example.test") as never, u)).rejects.toBeInstanceOf(BadRequestException);
        expect(await prisma.order.count({ where: { userId: u } })).toBe(0);
      }
    });

    it("parallel orders and one approval: whichever order commits first is seen by the approval; no deadlock", async () => {
      for (let i = 0; i < 4; i++) {
        const u = await mkUser(`mix-${i}`);
        const req = await mkRequest(u);
        const results = await Promise.allSettled([
          orders.create(orderDto("m@example.test") as never, u),
          orders.create(orderDto("m@example.test") as never, u),
          customers.approveDeletionRequest(req.id, "a"),
        ]);
        const approved =
          (await prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id: req.id } })).status === "APPROVED";
        const orderCount = await prisma.order.count({ where: { userId: u } });
        if (approved) {
          // anonymised => every order that exists was created BEFORE the approval and was terminal... none can exist as active
          const active = await prisma.order.count({
            where: { userId: u, status: { in: ["PENDING", "CONFIRMED", "PROCESSING", "PAID", "SHIPPED"] } },
          });
          expect(active).toBe(0);
          expect(orderCount).toBe(0);
        } else {
          expect(results[2].status).toBe("rejected");
          expect(await isAnonymised(u)).toBe(false);
        }
      }
    });
  });

  describe("083: one pending request per user (database constraint)", () => {
    it("two simultaneous submissions leave exactly one PENDING row and both calls answer", async () => {
      const u = await mkUser("dup");
      const [a, b] = await Promise.all([
        customers.createDeletionRequest(u, { reason: "r" } as never),
        customers.createDeletionRequest(u, { reason: "r" } as never),
      ]);
      expect(a.id).toBe(b.id);
      expect(await prisma.dataDeletionRequest.count({ where: { userId: u, status: "PENDING" } })).toBe(1);
    });
    it("the database itself refuses a second PENDING row", async () => {
      const u = await mkUser("dup2");
      await mkRequest(u);
      await expect(mkRequest(u)).rejects.toMatchObject({ code: "P2002" });
    });
    it("different users are independent; a resolved request does not block a new one", async () => {
      const [x, y] = [await mkUser("ind-x"), await mkUser("ind-y")];
      await Promise.all([mkRequest(x), mkRequest(y)]);
      const first = await prisma.dataDeletionRequest.findFirstOrThrow({ where: { userId: x } });
      await customers.rejectDeletionRequest(first.id, { adminNotes: "n" } as never, "a");
      await expect(mkRequest(x)).resolves.toBeTruthy();
    });
  });

  describe("086: deleted customers stay deleted", () => {
    it("unblock of an anonymised customer is refused and the account stays inactive", async () => {
      const u = await mkUser("unb");
      await customers.deleteCustomer(u, "admin");
      await expect(customers.unblockCustomer(u, "admin")).rejects.toBeInstanceOf(BadRequestException);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: u } });
      expect(after).toMatchObject({ isActive: false, fullName: "Anonymized User" });
    });
    it("a blocked (not deleted) customer can still be unblocked", async () => {
      const u = await mkUser("unb2");
      await prisma.user.update({ where: { id: u }, data: { isBlocked: true, isActive: false } });
      await customers.unblockCustomer(u, "admin");
      expect(await prisma.user.findUniqueOrThrow({ where: { id: u } })).toMatchObject({
        isBlocked: false,
        isActive: true,
      });
    });
    it("a concurrent delete and unblock never leave an active, deleted account", async () => {
      for (let i = 0; i < 5; i++) {
        const u = await mkUser(`unb-race-${i}`);
        await prisma.user.update({ where: { id: u }, data: { isBlocked: true, isActive: false } });
        await Promise.allSettled([customers.deleteCustomer(u, "a"), customers.unblockCustomer(u, "a")]);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: u } });
        if (after.deletedAt) expect(after.isActive).toBe(false);
      }
    });
  });
});
