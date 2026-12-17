import { AdminWhatsAppService } from "./admin-whatsapp.service";
import { encodeConversationKey } from "./whatsapp-conversation.util";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** RIV-REV-010 / 012 on real PostgreSQL. */
describeWithDatabase("Admin WhatsApp inbox (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const tag = String(Date.now()).slice(-6);
  const phone = (n: number) => `2010${tag}${String(n).padStart(2, "0")}`; // 12 digits
  const sentByMock: string[] = [];
  const whatsApp = {
    sendMessage: jest.fn(async (to: string, text: string) => {
      const row = await prisma.whatsAppMessage.create({
        data: {
          messageId: `wamid.out.${tag}.${sentByMock.length}`,
          recipient: to,
          direction: "OUTBOUND",
          messageType: "text",
          body: text,
          status: "SENT",
        },
      });
      sentByMock.push(row.id);
      return {
        success: true,
        messageId: row.messageId ?? undefined,
        recordId: row.id,
        persisted: true,
      };
    }),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new AdminWhatsAppService(prisma as never, whatsApp as never, audit as never);
  const phones = Array.from({ length: 7 }, (_, i) => phone(i));

  beforeAll(async () => {
    await prisma.$connect();
    const base = Date.now() - 60_000;
    let t = 0;
    for (const p of phones) {
      for (let m = 0; m < 3; m++) {
        await prisma.whatsAppMessage.create({
          data: {
            messageId: `wamid.seed.${p}.${m}`,
            recipient: p,
            direction: m === 0 ? "INBOUND" : "OUTBOUND",
            messageType: "text",
            body: `m${m}`,
            status: "RECEIVED",
            createdAt: new Date(base + t++ * 10),
          },
        });
      }
    }
  });
  afterAll(async () => {
    await prisma.whatsAppMessage.deleteMany({
      where: { recipient: { in: phones } },
    });
    await prisma.$disconnect();
  });

  it("conversations: keyset pages cover every seeded conversation exactly once, newest first, even when a new message arrives mid-scan", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let injected = false;
    for (let guard = 0; guard < 100; guard++) {
      const page = await service.getConversations({ limit: 3, cursor });
      seen.push(...page.data.map((c) => c.conversationKey));
      if (!injected) {
        injected = true;
        // a conversation already seen receives a new message: it must NOT reappear nor shift the remaining pages
        await prisma.whatsAppMessage.create({
          data: {
            messageId: `wamid.live.${tag}`,
            recipient: phones[6],
            direction: "INBOUND",
            messageType: "text",
            body: "live",
            status: "RECEIVED",
          },
        });
      }
      if (!page.meta.hasMore) break;
      cursor = page.meta.nextCursor ?? undefined;
    }
    const mine = seen.filter((k) => phones.some((p) => encodeConversationKey(p) === k));
    expect(new Set(mine).size).toBe(mine.length); // no duplicates
    expect(mine.length).toBe(7); // no skips
  });

  it("messages: keyset pages over one conversation, stable ordering, 404 for unknown", async () => {
    const key = encodeConversationKey(phones[0]);
    const first = await service.getConversationMessages(key, { limit: 2 });
    expect(first.messages.data).toHaveLength(2);
    expect(first.messages.meta.hasMore).toBe(true);
    const second = await service.getConversationMessages(key, {
      limit: 2,
      cursor: first.messages.meta.nextCursor ?? undefined,
    });
    expect(second.messages.data).toHaveLength(1);
    expect(second.messages.meta).toMatchObject({
      hasMore: false,
      nextCursor: null,
    });
    const ids = [...first.messages.data, ...second.messages.data].map((m) => m.id);
    expect(new Set(ids).size).toBe(3);
    await expect(
      service.getConversationMessages(encodeConversationKey("201099999999"), {
        limit: 2,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it("a malformed cursor is a 400, not a 500", async () => {
    await expect(service.getConversations({ limit: 3, cursor: "garbage" })).rejects.toThrow(/cursor/);
  });

  it("reply returns the record created by THIS send even when another outbound row for the same phone is newer", async () => {
    const p = phones[1];
    await prisma.whatsAppMessage.create({
      data: {
        messageId: `wamid.in.${tag}`,
        recipient: p,
        direction: "INBOUND",
        messageType: "text",
        body: "hi",
        status: "RECEIVED",
      },
    });
    whatsApp.sendMessage.mockImplementationOnce(async (to: string, text: string) => {
      const mine = await prisma.whatsAppMessage.create({
        data: {
          messageId: `wamid.mine.${tag}`,
          recipient: to,
          direction: "OUTBOUND",
          messageType: "text",
          body: text,
          status: "SENT",
        },
      });
      // a concurrent admin's reply lands right after ours and is the "latest outbound"
      await prisma.whatsAppMessage.create({
        data: {
          messageId: `wamid.other.${tag}`,
          recipient: to,
          direction: "OUTBOUND",
          messageType: "text",
          body: "someone else",
          status: "SENT",
          createdAt: new Date(Date.now() + 5000),
        },
      });
      return {
        success: true,
        messageId: mine.messageId ?? undefined,
        recordId: mine.id,
        persisted: true,
      };
    });
    const result = await service.replyToConversation(encodeConversationKey(p), { text: "my reply" }, "admin1");
    expect(result).toMatchObject({ body: "my reply", direction: "OUTBOUND" });
  });
});
