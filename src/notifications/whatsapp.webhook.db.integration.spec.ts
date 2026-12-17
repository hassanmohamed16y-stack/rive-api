import { AgentEventsService } from "../agent-events/agent-events.service";
import { WhatsAppService } from "./whatsapp.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-006 / 007 on real PostgreSQL: concurrent duplicate deliveries store and queue exactly once; failures roll both back. */
describeWithDatabase("WhatsApp inbound webhook (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const agentEvents = new AgentEventsService(prisma as never);
  const service = new WhatsAppService(prisma as never, agentEvents);
  const tag = `wa${Date.now()}`;
  const ids: string[] = [];
  const payload = (id: string, text = "فين طلبي؟") => ({
    entry: [
      {
        changes: [
          {
            value: {
              messages: [{ id, from: "201012345678", type: "text", text: { body: text }, timestamp: "1793600000" }],
            },
          },
        ],
      },
    ],
  });

  beforeAll(async () => {
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.agentOutbox.deleteMany({ where: { id: { in: ids.map((i) => `evt_wa_in_${i}`) } } });
    await prisma.whatsAppMessage.deleteMany({ where: { messageId: { in: ids } } });
    await prisma.$disconnect();
  });

  it("25 simultaneous deliveries of ONE message: one inbox row, one agent event, every call acknowledged", async () => {
    const id = `wamid.${tag}.concurrent`;
    ids.push(id);
    const results = await Promise.all(Array.from({ length: 25 }, () => service.handleWebhookPayload(payload(id))));
    expect(results.every((r) => r.success)).toBe(true);
    expect(await prisma.whatsAppMessage.count({ where: { messageId: id } })).toBe(1);
    expect(await prisma.agentOutbox.count({ where: { id: `evt_wa_in_${id}` } })).toBe(1);
  });

  it("a sequential redelivery later is a no-op as well", async () => {
    const id = `wamid.${tag}.redelivery`;
    ids.push(id);
    await service.handleWebhookPayload(payload(id));
    await service.handleWebhookPayload(payload(id));
    expect(await prisma.whatsAppMessage.count({ where: { messageId: id } })).toBe(1);
    expect(await prisma.agentOutbox.count({ where: { id: `evt_wa_in_${id}` } })).toBe(1);
  });

  it("if the outbox write fails the inbox row is rolled back too, the webhook answers 5xx, and the redelivery then succeeds", async () => {
    const id = `wamid.${tag}.rollback`;
    ids.push(id);
    // an outbox row already owns the deterministic event id -> the transaction fails as a whole
    await prisma.agentOutbox.create({
      data: { id: `evt_wa_in_${id}`, type: "whatsapp.inbound", payload: {}, status: "delivered" },
    });
    await expect(service.handleWebhookPayload(payload(id))).rejects.toThrow(/retry/);
    expect(await prisma.whatsAppMessage.count({ where: { messageId: id } })).toBe(0); // nothing half-stored
    await prisma.agentOutbox.delete({ where: { id: `evt_wa_in_${id}` } });
    await expect(service.handleWebhookPayload(payload(id))).resolves.toEqual({ success: true }); // Meta's retry
    expect(await prisma.whatsAppMessage.count({ where: { messageId: id } })).toBe(1);
    expect(await prisma.agentOutbox.count({ where: { id: `evt_wa_in_${id}` } })).toBe(1);
  });
});
