/** RIV-REV-088 on real PostgreSQL: concurrent approve / reject of one pending approval has exactly one winner. */
import { ConflictException } from "@nestjs/common";
import { AutomationService } from "./automation.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("pending approval transitions (real PostgreSQL, concurrent)", () => {
  const prisma = createPrismaClient();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new AutomationService(prisma as never, audit as never);
  const tag = `auto${Date.now()}`;
  let workflowId = "";
  const userIds: string[] = [];

  beforeAll(async () => {
    await prisma.$connect();
    workflowId = (await prisma.workflow.create({ data: { name: `wf-${tag}` } })).id;
    for (const l of ["a", "b"])
      userIds.push(
        (
          await prisma.user.create({
            data: { email: `${tag}-${l}@example.test`, fullName: l, passwordHash: "x", role: "ADMIN" },
          })
        ).id,
      );
  });
  afterAll(async () => {
    await prisma.pendingApproval.deleteMany({ where: { workflowId } });
    await prisma.workflow.delete({ where: { id: workflowId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$disconnect();
  });
  beforeEach(() => audit.record.mockClear());

  const op = (kind: "approve" | "reject", id: string, user: string) =>
    kind === "approve" ? service.approvePendingApproval(id, user) : service.rejectPendingApproval(id, user);

  it.each([
    [["approve", "reject"]],
    [["reject", "approve"]],
    [["approve", "approve"]],
    [["reject", "reject"]],
    [["approve", "reject", "approve", "reject"]],
  ] as Array<[Array<"approve" | "reject">]>)(
    "%j: exactly one wins, the others get 409, one audit entry matching the stored state",
    async (ops) => {
      for (let round = 0; round < 8; round++) {
        audit.record.mockClear();
        const a = await prisma.pendingApproval.create({ data: { workflowId, actionDescription: "x" } });
        const results = await Promise.allSettled(ops.map((k, i) => op(k, a.id, userIds[i % 2])));
        const ok = results.filter((r) => r.status === "fulfilled");
        expect(ok).toHaveLength(1);
        for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ConflictException);
        const final = await prisma.pendingApproval.findUniqueOrThrow({ where: { id: a.id } });
        expect(["approved", "rejected"]).toContain(final.status);
        expect(audit.record).toHaveBeenCalledTimes(1);
        const entry = audit.record.mock.calls[0][0];
        expect(entry.action).toBe(
          final.status === "approved" ? "automation.pending_approval.approve" : "automation.pending_approval.reject",
        );
        expect(entry.userId).toBe(final.resolvedByUserId); // the audited actor is the one whose write is stored
        expect(entry.changes).toMatchObject({ status: final.status }); // the audited state is the committed state
        if (final.status === "approved") expect(entry.changes).toMatchObject({ executed: false }); // nothing external is triggered by a resolution
      }
    },
  );
});
