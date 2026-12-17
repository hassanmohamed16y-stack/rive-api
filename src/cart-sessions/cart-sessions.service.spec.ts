import { CartSessionsService } from "./cart-sessions.service";

function build(updateCount: number) {
  const prisma: any = {
    cartSession: {
      updateMany: jest.fn().mockResolvedValue({ count: updateCount }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ id: "s1", lastActivityAt: new Date(0) }),
      create: jest.fn(async ({ data }: any) => ({ id: "new", lastActivityAt: data.lastActivityAt })),
    },
  };
  return { service: new CartSessionsService(prisma), prisma };
}

describe("CartSessionsService.syncCart (public route)", () => {
  it("updates a guest's own guest cart", async () => {
    const { service, prisma } = build(1);
    await expect(service.syncCart({ sessionId: "s1", items: [] } as any)).resolves.toEqual({
      id: "s1",
      lastActivityAt: new Date(0),
    });
    expect(prisma.cartSession.updateMany.mock.calls[0][0].where).toEqual({ id: "s1", customerId: null });
  });

  it("only updates a logged-in customer's cart when it is theirs", async () => {
    const { service, prisma } = build(1);
    await service.syncCart({ sessionId: "s1", items: [] } as any, "user-1");
    expect(prisma.cartSession.updateMany.mock.calls[0][0].where).toEqual({ id: "s1", customerId: "user-1" });
  });

  it("never reassigns someone else's cart: a mismatched id just starts a new cart", async () => {
    const { service, prisma } = build(0);
    const result = await service.syncCart({ sessionId: "victim-cart", items: [{ variantId: "v" }] } as any, "attacker");
    expect(result.id).toBe("new");
    expect(prisma.cartSession.create.mock.calls[0][0].data.customerId).toBe("attacker");
    expect(prisma.cartSession.updateMany.mock.calls[0][0].data).not.toHaveProperty("customerId");
  });

  it("returns only id and lastActivityAt (no customer id or items echoed back)", async () => {
    const { service, prisma } = build(0);
    await service.syncCart({ items: [] } as any);
    expect(prisma.cartSession.create.mock.calls[0][0].select).toEqual({ id: true, lastActivityAt: true });
  });
});
