import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { AuditLogService } from "../audit-log/audit-log.service";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { SendWhatsAppReplyDto, WhatsAppPaginationQueryDto } from "./dto/whatsapp-reply.dto";
import {
  decodeConversationKey,
  encodeConversationKey,
  isValidPhone,
  maskPhoneNumber,
} from "./whatsapp-conversation.util";
import { WhatsAppService } from "./whatsapp.service";

const WINDOW_MS = 24 * 60 * 60 * 1000;

export function encodeWhatsAppCursor(date: Date, key: string): string {
  return Buffer.from(JSON.stringify({ d: date.toISOString(), i: key }), "utf8").toString("base64url");
}
export function decodeWhatsAppCursor(raw: string): { d: string; i: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { d?: unknown; i?: unknown };
    if (
      typeof parsed.d !== "string" ||
      typeof parsed.i !== "string" ||
      Number.isNaN(new Date(parsed.d).getTime()) ||
      parsed.i.length < 3 ||
      parsed.i.length > 120
    ) {
      throw new Error("shape");
    }
    return { d: parsed.d, i: parsed.i };
  } catch {
    throw new BadRequestException("cursor is not valid");
  }
}

@Injectable()
export class AdminWhatsAppService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsAppService: WhatsAppService,
    private readonly auditLogService: AuditLogService,
  ) {}

  private async resolveCustomerNames(phones: string[]): Promise<Map<string, string>> {
    const nameMap = new Map<string, string>();
    if (phones.length === 0) return nameMap;

    try {
      const orders = await this.prisma.order.findMany({
        where: {
          shippingPhone: { not: null },
          customerName: { not: null },
        },
        select: {
          shippingPhone: true,
          customerName: true,
        },
        orderBy: { createdAt: "desc" },
        take: 500,
      });

      for (const phone of phones) {
        const cleanTarget = phone.replace(/\D/g, "");
        const matched = orders.find((o) => {
          if (!o.shippingPhone) return false;
          const cleanOrderPhone = o.shippingPhone.replace(/\D/g, "");
          return cleanOrderPhone.endsWith(cleanTarget) || cleanTarget.endsWith(cleanOrderPhone);
        });
        if (matched?.customerName) {
          nameMap.set(phone, matched.customerName);
        }
      }
    } catch {
      // Best-effort match, never fail
    }

    return nameMap;
  }

  /**
   * RIV-REV-010: keyset pagination. Conversations are ordered by (last message time, phone) DESC and the cursor is the last
   * pair seen, so the cost of a page does not depend on how deep it is and nothing is skipped or repeated while messages
   * keep arriving. Only the page's own messages are read (no more "load every message of the page's recipients").
   */
  async getConversations(query: WhatsAppPaginationQueryDto) {
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const cursor = query.cursor ? decodeWhatsAppCursor(query.cursor) : null;

    const rows = await this.prisma.$queryRaw<Array<{ recipient: string; lastAt: Date }>>(Prisma.sql`
      SELECT "recipient", MAX("createdAt") AS "lastAt"
      FROM "WhatsAppMessage"
      GROUP BY "recipient"
      ${cursor ? Prisma.sql`HAVING (MAX("createdAt"), "recipient") < (${new Date(cursor.d)}, ${cursor.i})` : Prisma.empty}
      ORDER BY "lastAt" DESC, "recipient" DESC
      LIMIT ${limit + 1}
    `);
    const hasMore = rows.length > limit;
    const pageGroups = hasMore ? rows.slice(0, limit) : rows;
    const pageRecipients = pageGroups.map((g) => g.recipient);
    const last = pageGroups[pageGroups.length - 1];
    const nextCursor = hasMore && last ? encodeWhatsAppCursor(last.lastAt, last.recipient) : null;

    if (pageRecipients.length === 0) {
      return { data: [], meta: { limit, hasMore: false, nextCursor: null } };
    }

    const [latestPerRecipient, inboundStats, nameMap] = await Promise.all([
      this.prisma.$queryRaw<Array<{ recipient: string; body: string; direction: string; createdAt: Date }>>(Prisma.sql`
        SELECT DISTINCT ON ("recipient") "recipient", "body", "direction", "createdAt"
        FROM "WhatsAppMessage"
        WHERE "recipient" IN (${Prisma.join(pageRecipients)})
        ORDER BY "recipient", "createdAt" DESC, "id" DESC
      `),
      this.prisma.whatsAppMessage.groupBy({
        by: ["recipient"],
        where: { recipient: { in: pageRecipients }, direction: "INBOUND" },
        _count: { _all: true },
        _max: { createdAt: true },
      }),
      this.resolveCustomerNames(pageRecipients),
    ]);
    const latestMap = new Map(latestPerRecipient.map((m) => [m.recipient, m]));
    const inboundMap = new Map(inboundStats.map((g) => [g.recipient, g]));
    const windowStart = Date.now() - WINDOW_MS;

    const data = pageRecipients.map((recipient) => {
      const lastMsg = latestMap.get(recipient);
      const inbound = inboundMap.get(recipient);
      const latestInboundAt = inbound?._max.createdAt ?? null;
      return {
        conversationKey: encodeConversationKey(recipient),
        phone: maskPhoneNumber(recipient),
        lastMessageText: lastMsg?.body ?? "",
        lastMessageAt: lastMsg?.createdAt ?? null,
        lastDirection: lastMsg?.direction ?? "",
        inboundCount: inbound?._count._all ?? 0,
        windowOpen: Boolean(latestInboundAt && latestInboundAt.getTime() >= windowStart),
        windowExpiresAt: latestInboundAt ? new Date(latestInboundAt.getTime() + WINDOW_MS).toISOString() : null,
        customerName: nameMap.get(recipient) ?? null,
      };
    });

    return { data, meta: { limit, hasMore, nextCursor } };
  }

  async getConversationMessages(conversationKey: string, query: WhatsAppPaginationQueryDto) {
    const decodedPhone = decodeConversationKey(conversationKey);
    if (!isValidPhone(decodedPhone)) {
      throw new NotFoundException("Conversation not found");
    }
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const cursor = query.cursor ? decodeWhatsAppCursor(query.cursor) : null;

    const where: Prisma.WhatsAppMessageWhereInput = { recipient: decodedPhone };
    if (cursor) {
      const at = new Date(cursor.d);
      where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: cursor.i } }];
    }

    const [rows, latestInbound, anyMessage, nameMap] = await Promise.all([
      this.prisma.whatsAppMessage.findMany({
        where,
        select: { id: true, direction: true, messageType: true, body: true, status: true, createdAt: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
      this.prisma.whatsAppMessage.findFirst({
        where: { recipient: decodedPhone, direction: "INBOUND" },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true },
      }),
      cursor
        ? Promise.resolve(true)
        : this.prisma.whatsAppMessage.findFirst({ where: { recipient: decodedPhone }, select: { id: true } }),
      this.resolveCustomerNames([decodedPhone]),
    ]);
    if (!anyMessage && rows.length === 0) {
      throw new NotFoundException("Conversation not found");
    }

    const hasMore = rows.length > limit;
    const messages = hasMore ? rows.slice(0, limit) : rows;
    const last = messages[messages.length - 1];
    const windowOpen = Boolean(latestInbound && latestInbound.createdAt.getTime() >= Date.now() - WINDOW_MS);
    const windowExpiresAt = latestInbound
      ? new Date(latestInbound.createdAt.getTime() + WINDOW_MS).toISOString()
      : null;

    return {
      conversation: {
        conversationKey,
        phone: maskPhoneNumber(decodedPhone),
        windowOpen,
        windowExpiresAt,
        customerName: nameMap.get(decodedPhone) ?? null,
      },
      messages: {
        data: messages,
        meta: { limit, hasMore, nextCursor: hasMore && last ? encodeWhatsAppCursor(last.createdAt, last.id) : null },
      },
    };
  }

  async replyToConversation(conversationKey: string, dto: SendWhatsAppReplyDto, userId?: string) {
    const decodedPhone = decodeConversationKey(conversationKey);
    if (!isValidPhone(decodedPhone)) {
      throw new NotFoundException("Conversation not found");
    }

    const latestInbound = await this.prisma.whatsAppMessage.findFirst({
      where: { recipient: decodedPhone, direction: "INBOUND" },
      orderBy: { createdAt: "desc" },
    });

    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    if (!latestInbound || latestInbound.createdAt < twentyFourHoursAgo) {
      throw new BadRequestException(
        "The 24-hour reply window has expired. WhatsApp only allows free-text replies within 24 hours of the customer's last message.",
      );
    }

    // RIV-REV-012: the record that belongs to THIS send is looked up by the id sendMessage returned - never "the latest
    // outbound row for this phone", which another admin's concurrent reply could have written.
    const sent = await this.whatsAppService.sendMessage(decodedPhone, dto.text, "text");
    const createdRecord = sent.recordId
      ? await this.prisma.whatsAppMessage.findUnique({
          where: { id: sent.recordId },
          select: { id: true, direction: true, messageType: true, body: true, status: true, createdAt: true },
        })
      : null;

    const maskedPhone = maskPhoneNumber(decodedPhone);

    await this.auditLogService.record({
      userId,
      action: "whatsapp.message.send",
      entityType: "WhatsAppConversation",
      entityId: maskedPhone,
      changes: {
        textLength: dto.text.length,
        messageId: sent.messageId ?? null,
        recordId: sent.recordId ?? null,
        persisted: sent.persisted ?? Boolean(createdRecord),
      },
    });

    // persisted:false means WhatsApp accepted the message but the local copy could not be stored (RIV-REV-011).
    return (
      createdRecord ?? {
        id: null,
        direction: "OUTBOUND",
        messageType: "text",
        body: dto.text,
        status: "SENT",
        createdAt: new Date().toISOString(),
        persisted: false,
      }
    );
  }
}
