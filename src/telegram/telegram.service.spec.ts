import { TelegramService } from "./telegram.service";

describe("TelegramService", () => {
  const env = { ...process.env };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = "123:TEST";
    process.env.TELEGRAM_OWNER_CHAT_ID = "1691833166";
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) });
    (global as any).fetch = fetchMock;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  const sentTexts = () => fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).text);

  function prismaWith(rows: any[], claim: any[] = [{ attempts: 1 }]) {
    const update = jest.fn().mockResolvedValue({});
    const queryRaw = jest.fn().mockResolvedValueOnce(rows);
    rows.forEach(() => queryRaw.mockResolvedValueOnce(claim));
    return { $queryRaw: queryRaw, telegramDelivery: { update, count: jest.fn().mockResolvedValue(0) } };
  }

  it("is off without token or chat id", async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    const service = new TelegramService({} as any);
    await expect(service.dispatchPending()).resolves.toMatchObject({ enabled: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a claimed event once and marks it sent", async () => {
    const prisma = prismaWith([
      {
        id: "evt_1",
        type: "order.created",
        payload: { type: "order.created", data: { order: { order_number: "RIV-1" } } },
      },
    ]);
    const summary = await new TelegramService(prisma as any).dispatchPending();
    expect(summary).toMatchObject({ sent: 1, failed: 0 });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).chat_id).toBe("1691833166");
    expect(sentTexts()[0]).toContain("RIV-1");
    expect(prisma.telegramDelivery.update.mock.calls[0][0].data.status).toBe("sent");
  });

  it("skips events another worker already claimed and silent event types", async () => {
    const prisma = prismaWith(
      [{ id: "evt_2", type: "order.created", payload: { type: "order.created", data: {} } }],
      [],
    );
    await new TelegramService(prisma as any).dispatchPending();
    expect(fetchMock).not.toHaveBeenCalled();

    const prisma2 = prismaWith([
      { id: "evt_3", type: "stock.changed", payload: { type: "stock.changed", data: { available: 5, delta: -1 } } },
    ]);
    const s = await new TelegramService(prisma2 as any).dispatchPending();
    expect(s.skipped).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("schedules a retry when Telegram fails, and gives up after 5 tries", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ ok: false, description: "Bad Gateway" }),
    });
    const row = { id: "evt_4", type: "order.created", payload: { type: "order.created", data: {} } };
    let prisma = prismaWith([row], [{ attempts: 1 }]);
    await new TelegramService(prisma as any).dispatchPending();
    expect(prisma.telegramDelivery.update.mock.calls[0][0].data.status).toBe("retry");

    prisma = prismaWith([row], [{ attempts: 5 }]);
    await new TelegramService(prisma as any).dispatchPending();
    expect(prisma.telegramDelivery.update.mock.calls[0][0].data.status).toBe("failed");
  });

  it("never throws when the table is missing", async () => {
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(new Error('relation "TelegramDelivery" does not exist')) };
    await expect(new TelegramService(prisma as any).dispatchPending()).resolves.toMatchObject({ sent: 0 });
  });

  it("answers only the owner; strangers trigger a warning to the owner", async () => {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(null) },
      telegramDelivery: { count: jest.fn().mockResolvedValue(0) },
      telegramInboxUpdate: { count: jest.fn().mockResolvedValue(0) },
    };
    const service = new TelegramService(prisma as any);
    await service.handleUpdate({ message: { from: { id: 99, username: "x" }, chat: { id: 99 }, text: "حالة" } });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).chat_id).toBe("1691833166");
    expect(sentTexts()[0]).toContain("حساب غريب");

    await service.handleUpdate({ message: { from: { id: 1691833166 }, chat: { id: 1691833166 }, text: "حالة" } });
    expect(sentTexts()[1]).toContain("شغالين");
  });

  it("sets the webhook only when it points elsewhere", async () => {
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: { url: "https://old" } }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true, result: true }) });
    const service = new TelegramService({} as any);
    await expect(service.ensureWebhook("https://api.example.com/")).resolves.toBe("updated");
    const body = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(body.url).toBe("https://api.example.com/api/v1/telegram/webhook");
    expect(body.secret_token).toBe(service.webhookSecret());
  });
  describe("owner commands", () => {
    const OWNER = { from: { id: 1691833166 }, chat: { id: 1691833166 } };
    const say = (service: TelegramService, text: string) => service.handleUpdate({ message: { ...OWNER, text } });
    const make = () => {
      const settings = { setMaintenanceMode: jest.fn().mockResolvedValue({}) };
      const prisma = {
        order: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
        telegramDelivery: { count: jest.fn().mockResolvedValue(0) },
      };
      return { settings, prisma, service: new TelegramService(prisma as any, settings as any) };
    };

    it("closing the store needs a second message, and only then changes it", async () => {
      const { service, settings } = make();
      await say(service, "اقفل المتجر");
      expect(settings.setMaintenanceMode).not.toHaveBeenCalled();
      expect(sentTexts()[0]).toContain("تأكيد");
      await say(service, "تأكيد");
      expect(settings.setMaintenanceMode).toHaveBeenCalledWith(true, { source: "telegram" });
      expect(sentTexts()[1]).toContain("اتقفل");
    });

    it("opening works the same way and can be cancelled", async () => {
      const { service, settings } = make();
      await say(service, "افتح المتجر");
      await say(service, "الغاء");
      await say(service, "تأكيد");
      expect(settings.setMaintenanceMode).not.toHaveBeenCalled();
      await say(service, "افتح المتجر");
      await say(service, "تأكيد");
      expect(settings.setMaintenanceMode).toHaveBeenCalledWith(false, { source: "telegram" });
    });

    it("a confirmation with nothing pending, or after 2 minutes, does nothing", async () => {
      const { service, settings } = make();
      await say(service, "تأكيد");
      expect(settings.setMaintenanceMode).not.toHaveBeenCalled();
      const now = jest.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      await say(service, "اقفل المتجر");
      now.mockReturnValue(1_000_000 + 3 * 60_000);
      await say(service, "تأكيد");
      expect(settings.setMaintenanceMode).not.toHaveBeenCalled();
      now.mockRestore();
    });

    it("strangers cannot close the store", async () => {
      const { service, settings } = make();
      await service.handleUpdate({ message: { from: { id: 5 }, chat: { id: 5 }, text: "اقفل المتجر" } });
      await service.handleUpdate({ message: { from: { id: 5 }, chat: { id: 5 }, text: "تأكيد" } });
      expect(settings.setMaintenanceMode).not.toHaveBeenCalled();
    });

    it("lists pending orders instead of the sales report", async () => {
      const { service, prisma } = make();
      prisma.order.findMany.mockResolvedValue([
        { orderNumber: "RIV-1", createdAt: new Date("2026-11-01T10:00:00Z"), totalAmount: 350, paymentMethod: "COD" },
      ]);
      await say(service, "طلبات معلقة");
      expect(prisma.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { status: "PENDING" } }));
      expect(sentTexts()[0]).toContain("RIV-1");
    });
  });
});
