import { AgentApiService } from "./agent-api.service";
import { signAgentEvent } from "../agent-events/agent-events.signing";

describe("AgentApiService.verifyWebhookSignature (the signing secret stays in the backend)", () => {
  const svc = new AgentApiService({} as never, {} as never, {} as never);
  const saved = process.env.RIVE_AGENT_WEBHOOK_SECRET;
  const SECRET = "unit-test-secret-0123456789abcdef0123456789";
  const now = () => Math.floor(Date.now() / 1000);
  afterEach(() => {
    if (saved === undefined) delete process.env.RIVE_AGENT_WEBHOOK_SECRET;
    else process.env.RIVE_AGENT_WEBHOOK_SECRET = saved;
  });

  it("accepts a genuine signature", () => {
    process.env.RIVE_AGENT_WEBHOOK_SECRET = SECRET;
    const ts = now();
    const raw = '{"event_id":"e1"}';
    expect(
      svc.verifyWebhookSignature({ timestamp: ts, signature: signAgentEvent(SECRET, ts, raw), raw_body: raw }),
    ).toEqual({
      ok: true,
      reason: "ok",
    });
  });
  it("rejects a tampered body, a wrong secret and a wrong timestamp", () => {
    process.env.RIVE_AGENT_WEBHOOK_SECRET = SECRET;
    const ts = now();
    const sig = signAgentEvent(SECRET, ts, '{"a":1}');
    expect(svc.verifyWebhookSignature({ timestamp: ts, signature: sig, raw_body: '{"a":2}' }).reason).toBe(
      "bad_signature",
    );
    expect(
      svc.verifyWebhookSignature({
        timestamp: ts,
        signature: signAgentEvent("x".repeat(40), ts, '{"a":1}'),
        raw_body: '{"a":1}',
      }).ok,
    ).toBe(false);
    expect(svc.verifyWebhookSignature({ timestamp: ts + 1, signature: sig, raw_body: '{"a":1}' }).ok).toBe(false);
  });
  it("rejects a replay older than 300 s and one from the future", () => {
    process.env.RIVE_AGENT_WEBHOOK_SECRET = SECRET;
    for (const ts of [now() - 301, now() + 301]) {
      const raw = "{}";
      expect(
        svc.verifyWebhookSignature({ timestamp: ts, signature: signAgentEvent(SECRET, ts, raw), raw_body: raw }).reason,
      ).toBe("stale_timestamp");
    }
  });
  it("fails closed when no secret is configured, and for non-ASCII signature headers", () => {
    delete process.env.RIVE_AGENT_WEBHOOK_SECRET;
    expect(svc.verifyWebhookSignature({ timestamp: now(), signature: "v1=ab", raw_body: "{}" }).reason).toBe(
      "no_secret",
    );
    process.env.RIVE_AGENT_WEBHOOK_SECRET = SECRET;
    expect(svc.verifyWebhookSignature({ timestamp: now(), signature: "v1=é", raw_body: "{}" }).ok).toBe(false);
  });
});
