import { AutomationService } from "./automation.service";

describe("P2b-S2-11 pending approvals list is capped", () => {
  it("findMany is called with a take", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const svc = new AutomationService({ pendingApproval: { findMany } } as never, {} as never);
    await svc.getPendingApprovals();
    expect(findMany.mock.calls[0][0].take).toBeLessThanOrEqual(200);
    expect(findMany.mock.calls[0][0].take).toBeGreaterThan(0);
  });
});
