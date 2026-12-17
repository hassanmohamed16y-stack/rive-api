import { AuditLogService } from "./audit-log.service";

describe("AuditLogService (RIV-REV-040)", () => {
  it("record() is best-effort: a DB failure is logged, not thrown (non-sensitive trail)", async () => {
    const prisma = { auditLog: { create: jest.fn().mockRejectedValue(new Error("down")) } };
    const svc = new AuditLogService(prisma as never);
    await expect(svc.record({ action: "a", entityType: "T", entityId: "1" })).resolves.toBeUndefined();
  });
  it("recordStrict() throws when the write fails, so a sensitive change cannot succeed without its audit row", async () => {
    const prisma = { auditLog: { create: jest.fn().mockRejectedValue(new Error("down")) } };
    const svc = new AuditLogService(prisma as never);
    await expect(svc.recordStrict({ action: "a", entityType: "T", entityId: "1" })).rejects.toThrow("down");
  });
  it("recordStrict() writes through the supplied transaction client, not the global one", async () => {
    const prisma = { auditLog: { create: jest.fn() } };
    const tx = { auditLog: { create: jest.fn().mockResolvedValue({}) } };
    const svc = new AuditLogService(prisma as never);
    await svc.recordStrict({ action: "a", entityType: "T", entityId: "1", changes: { x: 1 } }, tx as never);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  describe("RIV-REV-064 pagination is bounded in the service", () => {
    const make = () => {
      const prisma = { auditLog: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) } };
      return { prisma, svc: new AuditLogService(prisma as never) };
    };
    it.each([
      [{ limit: 1_000_000, page: 1 }, 100, 0],
      [{ limit: 50, page: 99_999_999 }, 50, 999 * 50],
      [{ limit: -5, page: -3 }, 1, 0],
      [{ limit: Number.NaN, page: Number.NaN }, 20, 0],
      [{ limit: "abc" as never, page: "7" as never }, 20, 6 * 20],
      [{}, 20, 0],
      [{ limit: 2.9, page: 2.2 }, 2, 2],
    ])("query %j -> take %i skip %i", async (q, take, skip) => {
      const { prisma, svc } = make();
      await svc.findAll(q as never);
      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ take, skip }));
    });
  });
});
