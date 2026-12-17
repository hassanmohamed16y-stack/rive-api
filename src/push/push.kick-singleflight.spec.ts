import { PushService } from "./push.service";

/** PERF-02: a burst of checkouts must not start a burst of full notification passes. */
describe("PushService.kick single-flight", () => {
  function build() {
    const service = new PushService({} as never);
    const gate: { release: () => void } = { release: () => undefined };
    const dispatch = jest.spyOn(service, "dispatchPending").mockImplementation(
      () =>
        new Promise((resolve) => {
          gate.release = () => resolve({ enabled: false, collected: 0, sent: 0, skipped: 0, retried: 0, failed: 0 });
        }),
    );
    return { service, dispatch, gate };
  }

  it("30 concurrent kicks run one pass, not 30, and the callers that joined return at once", async () => {
    const { service, dispatch, gate } = build();
    const first = service.kick(60_000);
    const others = Array.from({ length: 29 }, () => service.kick(60_000));
    await Promise.all(others); // they returned without waiting for the running pass
    expect(dispatch).toHaveBeenCalledTimes(1);
    gate.release();
    await new Promise((r) => setImmediate(r)); // the follow-up pass requested by the joiners starts
    expect(dispatch).toHaveBeenCalledTimes(2);
    gate.release();
    await first;
    expect(dispatch).toHaveBeenCalledTimes(2); // 30 kicks -> 2 passes
  });

  it("an event committed during a running pass is still handled (follow-up pass)", async () => {
    const { service, dispatch, gate } = build();
    const first = service.kick(60_000);
    await service.kick(60_000); // arrives while the first pass runs
    gate.release();
    await new Promise((r) => setImmediate(r));
    expect(dispatch).toHaveBeenCalledTimes(2);
    gate.release();
    await first;
  });

  it("a failing pass does not leave the guard stuck", async () => {
    const service = new PushService({} as never);
    const dispatch = jest.spyOn(service, "dispatchPending").mockRejectedValueOnce(new Error("db down"));
    await expect(service.kick()).resolves.toBeUndefined();
    dispatch.mockResolvedValue({ enabled: false, collected: 0, sent: 0, skipped: 0, retried: 0, failed: 0 });
    await service.kick();
    expect(dispatch).toHaveBeenCalledTimes(2);
  });
});
