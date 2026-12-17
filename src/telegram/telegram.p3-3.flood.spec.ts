/** P2b-S2-16: messages from strangers must not flood the owner; the store toggle is already audited (P2b-S2-3). */
import { TelegramService } from "./telegram.service";

describe("P2b-S2-16 stranger alerts are rate-limited", () => {
  const ENV = { ...process.env };
  beforeEach(() => {
    process.env.TELEGRAM_BOT_TOKEN = "t";
    process.env.TELEGRAM_OWNER_CHAT_ID = "111";
  });
  afterEach(() => {
    process.env = { ...ENV };
    jest.useRealTimers();
  });

  const stranger = (id: number) => ({ message: { from: { id }, chat: { id }, text: "hi" } });

  it("100 messages from strangers give the owner one alert per 10 minutes, then a summary with the count", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-12-11T10:00:00Z"));
    const service = new TelegramService({} as never);
    const send = jest.spyOn(service as any, "sendToOwner").mockResolvedValue(undefined);
    for (let i = 0; i < 100; i++) await service.handleUpdate(stranger(900 + i));
    expect(send).toHaveBeenCalledTimes(1);
    jest.setSystemTime(new Date("2026-12-11T10:11:00Z"));
    await service.handleUpdate(stranger(5));
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[1][0])).toContain("100"); // the 99 suppressed ones + this one are counted
  });

  it("the owner's own messages are never suppressed", async () => {
    const service = new TelegramService({} as never);
    const send = jest.spyOn(service as any, "sendToOwner").mockResolvedValue(undefined);
    for (let i = 0; i < 3; i++)
      await service.handleUpdate({ message: { from: { id: 111 }, chat: { id: 111 }, text: "hello" } });
    expect(send).toHaveBeenCalledTimes(3);
  });
});
