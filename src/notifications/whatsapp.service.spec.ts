import { BadGatewayException, BadRequestException, HttpException, ServiceUnavailableException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { Prisma } from "../generated/prisma/client";
import { AgentEventsService } from "../agent-events/agent-events.service";
import { PrismaService } from "../prisma/prisma.service";
import { WhatsAppService } from "./whatsapp.service";

describe("WhatsAppService", () => {
  let service: WhatsAppService;
  const originalEnv = process.env;
  const prismaMock: {
    whatsAppMessage: Record<string, jest.Mock>;
    $transaction: jest.Mock;
  } = {
    $transaction: jest.fn(),
    whatsAppMessage: {
      create: jest.fn().mockResolvedValue({ id: "msg_123" }),
      upsert: jest.fn().mockResolvedValue({ id: "msg_123" }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findMany: jest.fn().mockResolvedValue([{ id: "msg_123", rawPayload: { old: "data" } }]),
      update: jest.fn().mockResolvedValue({ id: "msg_123" }),
      findUnique: jest.fn().mockResolvedValue(null),
    },
  };
  const agentEventsMock = {
    enqueueSafe: jest.fn().mockResolvedValue("evt_1"),
    enqueue: jest.fn().mockResolvedValue("evt_1"),
    kick: jest.fn().mockResolvedValue(undefined),
  };
  // RIV-REV-006/007: an inbound message and its agent event are written in ONE transaction (same client object here)
  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["messageId"] },
    });

  beforeEach(async () => {
    jest.clearAllMocks();
    prismaMock.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prismaMock));
    process.env = { ...originalEnv };
    delete process.env.WHATSAPP_ACCESS_TOKEN;
    delete process.env.WHATSAPP_PHONE_NUMBER_ID;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WhatsAppService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: AgentEventsService, useValue: agentEventsMock },
      ],
    }).compile();

    service = module.get<WhatsAppService>(WhatsAppService);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("throws ServiceUnavailableException (503) when sendMessage is called without credentials", async () => {
    await expect(service.sendMessage("+201234567890", "Test message")).rejects.toThrow(ServiceUnavailableException);
  });

  it("throws ServiceUnavailableException (503) when test message is requested without credentials", async () => {
    await expect(service.sendTestMessage("+201234567890")).rejects.toThrow(ServiceUnavailableException);
  });

  it("sends message successfully via fetch when credentials are valid", async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";

    const mockFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({
        messages: [{ id: "wmid.HBgL" }],
      }),
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    const result = await service.sendTestMessage("+201234567890", "Custom message");

    expect(mockFetch).toHaveBeenCalledWith(
      "https://graph.facebook.com/v21.0/123456789/messages",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer valid_token",
        }),
      }),
    );
    expect(result).toEqual({
      success: true,
      messageId: "wmid.HBgL",
      recordId: "msg_123",
      persisted: true,
    });
  });

  describe("RIV-REV-011: the provider accepted the message but the local copy cannot be saved", () => {
    const ok = () => {
      process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
      process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue({ messages: [{ id: "wamid.SENT" }] }),
      }) as unknown as typeof fetch;
    };
    it("still reports success (with persisted:false) so the caller does not send the message a second time", async () => {
      ok();
      prismaMock.whatsAppMessage.upsert.mockRejectedValue(new Error("db down"));
      const result = await service.sendMessage("+201234567890", "hello");
      expect(result).toEqual({
        success: true,
        messageId: "wamid.SENT",
        recordId: null,
        persisted: false,
      });
      expect(prismaMock.whatsAppMessage.upsert).toHaveBeenCalledTimes(2); // retried once
      prismaMock.whatsAppMessage.upsert.mockResolvedValue({ id: "msg_123" });
    });
    it("a 2xx answer with an unreadable body is not reported as a failed send", async () => {
      process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
      process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockRejectedValue(new Error("bad json")),
      }) as unknown as typeof fetch;
      const result = await service.sendMessage("+201234567890", "hello");
      expect(result.success).toBe(true);
    });
    it("a failed-send record that cannot be saved does not hide the provider's real error", async () => {
      process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
      process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: jest.fn().mockResolvedValue(JSON.stringify({ error: { code: 131047 } })),
      }) as unknown as typeof fetch;
      prismaMock.whatsAppMessage.create.mockRejectedValueOnce(new Error("db down"));
      await expect(service.sendMessage("+201234567890", "hi")).rejects.toThrow(BadRequestException);
    });
  });

  it("maps Graph API error code 190 to BadGatewayException (502) and stores only code/status", async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";

    const mockFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: jest.fn().mockResolvedValue(
        JSON.stringify({
          error: { code: 190, message: "Invalid OAuth access token." },
        }),
      ),
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    await expect(service.sendMessage("+201234567890", "Test message")).rejects.toThrow(BadGatewayException);

    expect(prismaMock.whatsAppMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: "FAILED",
        rawPayload: { code: 190, status: 400 },
      }),
    });
  });

  it("maps Graph API error code 131047 to BadRequestException (400)", async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";

    const mockFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: jest.fn().mockResolvedValue(
        JSON.stringify({
          error: { code: 131047, message: "Re-engagement message needed" },
        }),
      ),
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    await expect(service.sendMessage("+201234567890", "Test message")).rejects.toThrow(BadRequestException);
  });

  it("maps Graph API rate limit codes (e.g. 130429) to 429 HttpException", async () => {
    process.env.WHATSAPP_ACCESS_TOKEN = "valid_token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";

    const mockFetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      text: jest.fn().mockResolvedValue(
        JSON.stringify({
          error: { code: 130429, message: "Rate limit hit" },
        }),
      ),
    });
    global.fetch = mockFetch as unknown as typeof fetch;

    let thrownError: any;
    try {
      await service.sendMessage("+201234567890", "Test message");
    } catch (err) {
      thrownError = err;
    }

    expect(thrownError).toBeInstanceOf(HttpException);
    expect(thrownError.getStatus()).toBe(429);
  });

  it("handles webhook status update for failed messages storing error code and title", async () => {
    const webhookPayload = {
      entry: [
        {
          changes: [
            {
              value: {
                statuses: [
                  {
                    id: "wmid.123",
                    status: "failed",
                    errors: [{ code: 131026, title: "Undeliverable" }],
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const res = await service.handleWebhookPayload(webhookPayload);
    expect(res).toEqual({ success: true });
    expect(prismaMock.whatsAppMessage.update).toHaveBeenCalledWith({
      where: { id: "msg_123" },
      data: {
        status: "FAILED",
        rawPayload: {
          old: "data",
          error: { code: 131026, title: "Undeliverable" },
        },
      },
    });
  });

  describe("inbound text messages -> whatsapp.inbound agent event", () => {
    const inbound = (msg: Record<string, unknown>) => ({
      entry: [{ changes: [{ value: { messages: [msg] } }] }],
    });

    it("emits one event for a new text message, stored in the same transaction as the message", async () => {
      await service.handleWebhookPayload(
        inbound({
          id: "wamid.A",
          from: "201012345678",
          type: "text",
          text: { body: "فين طلبي؟" },
          timestamp: "1793600000",
        }),
      );
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
      expect(prismaMock.whatsAppMessage.create).toHaveBeenCalledTimes(1);
      expect(agentEventsMock.enqueue).toHaveBeenCalledTimes(1);
      expect(agentEventsMock.enqueue).toHaveBeenCalledWith(
        prismaMock,
        "whatsapp.inbound",
        {
          message_id: "wamid.A",
          phone: "201012345678",
          text: "فين طلبي؟",
          received_at: new Date(1793600000 * 1000).toISOString(),
        },
        "backend",
        "evt_wa_in_wamid.A", // deterministic id: the outbox primary key is a second line of defence
      );
      expect(agentEventsMock.kick).toHaveBeenCalled();
    });

    it("RIV-REV-007: a message Meta delivers again (unique id already stored) is acknowledged and queues nothing", async () => {
      prismaMock.whatsAppMessage.create.mockRejectedValueOnce(duplicate());
      await expect(
        service.handleWebhookPayload(
          inbound({
            id: "wamid.A",
            from: "201012345678",
            type: "text",
            text: { body: "hi" },
          }),
        ),
      ).resolves.toEqual({ success: true });
      expect(agentEventsMock.kick).not.toHaveBeenCalled();
    });

    it("RIV-REV-007: two concurrent deliveries of the same message: exactly one stores and queues, the other is a no-op", async () => {
      let stored = false;
      prismaMock.whatsAppMessage.create.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 5));
        if (stored) throw duplicate();
        stored = true;
        return { id: "m1" };
      });
      const msg = inbound({
        id: "wamid.R",
        from: "201012345678",
        type: "text",
        text: { body: "hi" },
      });
      const results = await Promise.all([service.handleWebhookPayload(msg), service.handleWebhookPayload(msg)]);
      expect(results).toEqual([{ success: true }, { success: true }]);
      expect(agentEventsMock.enqueue).toHaveBeenCalledTimes(1);
      prismaMock.whatsAppMessage.create.mockReset();
      prismaMock.whatsAppMessage.create.mockResolvedValue({ id: "msg_123" });
    });

    it("RIV-REV-006: when the message cannot be stored the webhook answers 5xx (Meta retries) instead of 200 { success:false }", async () => {
      prismaMock.whatsAppMessage.create.mockRejectedValueOnce(new Error("db down"));
      await expect(
        service.handleWebhookPayload(
          inbound({
            id: "wamid.F",
            from: "201012345678",
            type: "text",
            text: { body: "hi" },
          }),
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it("RIV-REV-006: when the agent event cannot be queued the message is rolled back too and the webhook answers 5xx", async () => {
      agentEventsMock.enqueue.mockRejectedValueOnce(new Error("outbox down"));
      const failing = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prismaMock));
      prismaMock.$transaction = failing; // the transaction rejects as a whole
      await expect(
        service.handleWebhookPayload(
          inbound({
            id: "wamid.G",
            from: "201012345678",
            type: "text",
            text: { body: "hi" },
          }),
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it("the other messages of a batch are still stored when one fails (and the batch is then answered 5xx)", async () => {
      prismaMock.whatsAppMessage.create.mockRejectedValueOnce(new Error("db down")).mockResolvedValue({ id: "x" });
      const msg = (id: string) => ({
        id,
        from: "201012345678",
        type: "text",
        text: { body: id },
      });
      await expect(
        service.handleWebhookPayload({
          entry: [
            {
              changes: [{ value: { messages: [msg("wamid.1"), msg("wamid.2")] } }],
            },
          ],
        }),
      ).rejects.toThrow(ServiceUnavailableException);
      expect(prismaMock.whatsAppMessage.create).toHaveBeenCalledTimes(2);
    });

    it("does not queue an event for images or other non-text messages (but stores them)", async () => {
      await service.handleWebhookPayload(inbound({ id: "wamid.B", from: "201012345678", type: "image" }));
      expect(agentEventsMock.enqueue).not.toHaveBeenCalled();
      expect(prismaMock.whatsAppMessage.create).toHaveBeenCalledTimes(1);
    });

    it("a message with no id cannot be de-duplicated: it is skipped, not stored twice", async () => {
      await expect(
        service.handleWebhookPayload(inbound({ from: "201012345678", type: "text", text: { body: "x" } })),
      ).resolves.toEqual({ success: true });
      expect(prismaMock.whatsAppMessage.create).not.toHaveBeenCalled();
    });
  });

  describe("webhook verification and batching", () => {
    const original = process.env.WHATSAPP_VERIFY_TOKEN;
    afterEach(() => {
      if (original === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN;
      else process.env.WHATSAPP_VERIFY_TOKEN = original;
    });

    it("has no built-in verify token: with the variable unset nothing verifies", () => {
      delete process.env.WHATSAPP_VERIFY_TOKEN;
      expect(() => service.verifyWebhookChallenge("subscribe", "rive_whatsapp_verify_token", "c1")).toThrow();
      expect(() => service.verifyWebhookChallenge("subscribe", "", "c1")).toThrow();
    });

    it("verifies only the configured token", () => {
      process.env.WHATSAPP_VERIFY_TOKEN = "my-secret-token";
      expect(service.verifyWebhookChallenge("subscribe", "my-secret-token", "c1")).toBe("c1");
      expect(() => service.verifyWebhookChallenge("subscribe", "wrong", "c1")).toThrow();
    });

    it("stores messages from every entry and change in one delivery", async () => {
      const msg = (id: string) => ({
        id,
        from: "201012345678",
        type: "text",
        text: { body: id },
      });
      await service.handleWebhookPayload({
        entry: [
          {
            changes: [{ value: { messages: [msg("wamid.1")] } }, { value: { messages: [msg("wamid.2")] } }],
          },
          { changes: [{ value: { messages: [msg("wamid.3")] } }] },
        ],
      });
      expect(prismaMock.whatsAppMessage.create).toHaveBeenCalledTimes(3);
    });
  });
});
