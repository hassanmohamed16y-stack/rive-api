import { AuthService } from "./auth.service";

/** Sessions (devices) API: list, sign out one, sign out the others. */
describe("AuthService sessions", () => {
  function make() {
    const prisma: any = {
      refreshToken: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "t3",
            sessionId: "s1",
            userAgent: "Chrome",
            ip: "1.1.1.1",
            createdAt: new Date("2026-11-05T10:00:00Z"),
          },
          {
            id: "t2",
            sessionId: "s1",
            userAgent: "Chrome",
            ip: "1.1.1.1",
            createdAt: new Date("2026-11-05T09:00:00Z"),
          },
          { id: "t1", sessionId: null, userAgent: null, ip: null, createdAt: new Date("2026-11-04T09:00:00Z") },
        ]),
        updateMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    };
    const audit: any = { record: jest.fn() };
    const service = new AuthService(prisma, {} as any, audit, {} as any);
    return { prisma, audit, service };
  }

  it("groups token rotations into one session per device and marks the current one", async () => {
    const { service } = make();
    const sessions = await service.listSessions("u1", "s1");
    expect(sessions.map((s) => s.id)).toEqual(["s1", "t1"]);
    expect(sessions[0]).toMatchObject({ current: true, userAgent: "Chrome" });
    expect(sessions[1].current).toBe(false);
  });

  it("revokes one session of the same user only", async () => {
    const { service, prisma, audit } = make();
    expect(await service.revokeSession("u1", "s1")).toEqual({ revoked: true });
    expect(prisma.refreshToken.updateMany.mock.calls[0][0].where).toMatchObject({ userId: "u1", revokedAt: null });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: "auth.session-revoked" }));
  });

  it("signs out every other device but keeps the current one", async () => {
    const { service, prisma } = make();
    await service.revokeOtherSessions("u1", "s1");
    expect(prisma.refreshToken.updateMany.mock.calls[0][0].where).toEqual({
      userId: "u1",
      revokedAt: null,
      OR: [{ sessionId: null }, { sessionId: { not: "s1" } }],
    });
  });
});
