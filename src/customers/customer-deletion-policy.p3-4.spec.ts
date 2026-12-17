import { assertCustomerMayBeErased, assertCustomerMayPlaceOrder } from "./customer-deletion-policy";

/** P2b-S1-011: a client without raw-query support used to skip the account check entirely (fail open). */
describe("customer-deletion-policy never fails open (P2b-S1-011)", () => {
  const txWith = (user: unknown) => ({ user: { findUnique: jest.fn().mockResolvedValue(user) } }) as never;
  const active = { id: "u", role: "CUSTOMER", isActive: true, isBlocked: false, deletedAt: null };

  it("P3-4-S1-011a: deleted / blocked / inactive / missing accounts cannot place orders without $queryRaw", async () => {
    for (const bad of [
      null,
      { ...active, deletedAt: new Date() },
      { ...active, isBlocked: true },
      { ...active, isActive: false },
    ]) {
      await expect(assertCustomerMayPlaceOrder(txWith(bad), "u")).rejects.toThrow("can no longer place orders");
    }
    await expect(assertCustomerMayPlaceOrder(txWith(active), "u")).resolves.toBeUndefined();
  });

  it("P3-4-S1-011b: a client that can neither lock nor read refuses instead of allowing", async () => {
    await expect(assertCustomerMayPlaceOrder({} as never, "u")).rejects.toThrow();
    await expect(assertCustomerMayBeErased({} as never, "u")).rejects.toThrow();
  });

  it("P3-4-S1-011c: erasure guard rejects an already-deleted customer without $queryRaw", async () => {
    const tx = { ...(txWith({ ...active, deletedAt: new Date() }) as object), order: { count: jest.fn() } } as never;
    await expect(assertCustomerMayBeErased(tx, "u")).rejects.toThrow("already deleted");
  });
});
