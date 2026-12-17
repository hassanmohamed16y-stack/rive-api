import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { AdminDashboardService } from "./admin-dashboard.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** D2 on real PostgreSQL: the counts move by exactly what the fixtures add (deltas, so other suites' rows do not matter). */
describeWithDatabase("AdminDashboardService.getAttention (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const service = new AdminDashboardService(prisma as never);
  const tag = `att${Date.now()}`;
  const ids: string[] = [];
  const admin = { roleName: "full_admin", permissions: [] as string[] };
  const get = async () => Object.fromEntries((await service.getAttention(admin)).items.map((i) => [i.key, i.count]));

  beforeAll(() => prisma.$connect());
  afterAll(async () => {
    await prisma.order.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  it("pending orders, transfer proofs and soft-deleted orders are counted correctly", async () => {
    const before = await get();
    const mk = async (o: { status: OrderStatus; proof?: string; deleted?: boolean }) => {
      const r = await prisma.order.create({
        data: {
          orderNumber: `RIV-${tag}-${ids.length}`,
          totalAmount: 10,
          status: o.status,
          paymentStatus: PaymentStatus.PENDING,
          paymentProofUrl: o.proof ?? null,
          deletedAt: o.deleted ? new Date() : null,
        },
      });
      ids.push(r.id);
    };
    await mk({ status: OrderStatus.PENDING });
    await mk({ status: OrderStatus.PENDING, proof: `private:${tag}/p.png` });
    await mk({ status: OrderStatus.PENDING, deleted: true });
    await mk({ status: OrderStatus.CANCELLED, proof: `private:${tag}/q.png` });
    const after = await get();
    expect(after.ordersAwaitingConfirmation - before.ordersAwaitingConfirmation).toBe(2);
    expect(after.transferProofsToReview - before.transferProofsToReview).toBe(1);
  });
});
