import { AdminAgentEventsController } from "./agent-events.controller";

describe("P2b-S2-11 agent-events list paging is clamped", () => {
  it("a huge page / limit never reaches the service unclamped", () => {
    const list = jest.fn();
    const c = new AdminAgentEventsController({ list } as never);
    c.list(undefined, "99999999999999", "5000");
    const arg = list.mock.calls[0][0];
    expect(arg.page).toBeLessThanOrEqual(10_000);
    expect(arg.limit).toBeLessThanOrEqual(100);
    c.list(undefined, "abc", "-4");
    expect(list.mock.calls[1][0]).toMatchObject({ page: 1, limit: 20 });
  });
});
