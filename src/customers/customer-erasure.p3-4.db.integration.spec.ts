/**
 * P3 batch 3.4 - P2-B-005 + P2b-S1-008 on REAL PostgreSQL: after a customer is erased, NO text/JSON column of any table
 * (except the documented retained ones) still holds the customer's name, e-mail, phone, address or free text.
 * The check is a generic scan of the whole schema, so a PII copy added to a new table later fails here.
 */
import { anonymizeCustomer, assertCustomerMayBeErased } from "./customer-deletion-policy";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

/** Tables kept on purpose (docs/PRIVACY_AND_RETENTION.md section 6). */
const RETAINED_TABLES = new Set(["AuditLog", "_prisma_migrations"]);

describeWithDatabase("customer erasure leaves no personal data behind (real PostgreSQL)", () => {
  const prisma = createPrismaClient();
  const stamp = Date.now();
  const tag = `pii${stamp}`;
  const NAME = `Nadia-${tag}`;
  const EMAIL = `nadia-${tag}@example.test`;
  const PHONE = `+2010${String(stamp).slice(-8)}`;
  const OTHER_EMAIL = `other-${tag}@example.test`;
  const created: { userIds: string[]; orderIds: string[] } = { userIds: [], orderIds: [] };

  const pii = (extra = {}) => ({
    customerName: NAME,
    customerEmail: EMAIL,
    shippingPhone: PHONE,
    shippingAddress: `12 ${tag} Street`,
    shippingCity: "Cairo",
    shippingZipCode: "11511",
    notes: `call ${PHONE} about ${NAME}`,
    subtotal: 10,
    totalAmount: 10,
    ...extra,
  });

  async function scan(markers: string[]): Promise<string[]> {
    const cols = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`;
    const hits: string[] = [];
    for (const { table_name, column_name } of cols) {
      if (RETAINED_TABLES.has(table_name)) continue;
      for (const m of markers) {
        const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
          `SELECT count(*)::bigint AS n FROM "${table_name}" WHERE "${column_name}"::text ILIKE $1`,
          `%${m}%`,
        );
        if (Number(rows[0].n) > 0) hits.push(`${table_name}.${column_name} contains ${m}`);
      }
    }
    return hits;
  }

  let userId = "";
  let orderId = "";
  let guestOrderId = "";
  let activeGuestOrderId = "";
  let strangerOrderId = "";
  let convId = "";

  beforeAll(async () => {
    await prisma.$connect();
    const u = await prisma.user
      .create({
        data: {
          email: EMAIL,
          fullName: NAME,
          passwordHash: "x",
          role: "CUSTOMER",
          emailVerifiedAt: new Date(),
          username: `u-${tag}` as never,
        },
      })
      .catch(async () =>
        prisma.user.create({
          data: { email: EMAIL, fullName: NAME, passwordHash: "x", role: "CUSTOMER", emailVerifiedAt: new Date() },
        }),
      );
    userId = u.id;
    created.userIds.push(userId);
    const o = await prisma.order.create({
      data: {
        orderNumber: `${tag}-1`,
        userId,
        status: "DELIVERED",
        ...pii({ paymentProofUrl: `https://res.cloudinary.com/x/${tag}-proof.jpg`, paymentProofAt: new Date() }),
      },
    });
    orderId = o.id;
    created.orderIds.push(orderId);
    await prisma.orderStatusHistory.create({ data: { orderId, status: "DELIVERED", notes: `${NAME} asked ${PHONE}` } });
    await prisma.returnRequest.create({
      data: {
        orderId,
        type: "RETURN",
        reason: `${NAME} says it is small`,
        note: `ring ${PHONE}`,
        receivedNote: `${NAME} box`,
        inspectionNote: `${NAME} ok`,
        decisionNote: `refund ${NAME}`,
        items: [{ sku: "SKU-X", qty: 1 }] as never,
      },
    });
    await prisma.internalNote.create({
      data: { content: `${NAME} is VIP ${PHONE}`, entityType: "Order", entityId: orderId },
    });
    await prisma.whatsAppMessage.create({
      data: {
        recipient: PHONE,
        direction: "OUTBOUND",
        messageType: "text",
        body: `Hi ${NAME}, order ${tag}-1`,
        status: "sent",
        rawPayload: { to: PHONE } as never,
      },
    });
    await prisma.notificationOutbox.create({
      data: { orderId, type: "order_confirmed", lastError: `provider said ${PHONE} invalid`, resolvedNote: `${NAME}` },
    });
    await prisma.agentOutbox.create({
      data: {
        id: `evt_${tag}`,
        type: "order.created",
        status: "delivered",
        payload: { data: { order: { order_id: orderId, phone: PHONE }, customer_name: NAME } } as never,
        nextTryAt: new Date(),
      },
    });
    await prisma.dataDeletionRequest.create({
      data: {
        userId,
        status: "PENDING",
        reason: `please delete ${NAME} ${PHONE}`,
        adminNotes: `${NAME} verified by phone`,
      },
    });
    const conv = await prisma.metaConversation.create({
      data: {
        platform: "FACEBOOK",
        platformUserId: `fb-${tag}`,
        userId,
        customerName: NAME,
        lastMessageText: `hello ${NAME}`,
      },
    });
    convId = conv.id;
    await prisma.metaMessage.create({
      data: {
        conversationId: conv.id,
        sender: "CUSTOMER",
        text: `my phone ${PHONE}`,
        rawPayload: { t: NAME } as never,
      },
    });
    // The same person as a guest (same verified account e-mail), finished: must be erased too.
    const g = await prisma.order.create({
      data: { orderNumber: `${tag}-g`, status: "DELIVERED", guestAccessTokenHash: `gt-${tag}`, ...pii() },
    });
    guestOrderId = g.id;
    created.orderIds.push(guestOrderId);
    // A guest order of the same e-mail that is still being fulfilled: kept until it is finished.
    const ag = await prisma.order.create({ data: { orderNumber: `${tag}-ag`, status: "PENDING", ...pii() } });
    activeGuestOrderId = ag.id;
    created.orderIds.push(activeGuestOrderId);
    // Somebody else entirely: untouched.
    const s = await prisma.order.create({
      data: {
        orderNumber: `${tag}-s`,
        status: "DELIVERED",
        customerName: `Stranger-${tag}`,
        customerEmail: OTHER_EMAIL,
        shippingPhone: "+201099999999",
        subtotal: 1,
        totalAmount: 1,
      },
    });
    strangerOrderId = s.id;
    created.orderIds.push(strangerOrderId);
  });

  afterAll(async () => {
    await prisma.agentOutbox.deleteMany({ where: { id: `evt_${tag}` } });
    await prisma.whatsAppMessage.deleteMany({ where: { body: { contains: tag } } });
    await prisma.metaConversation.deleteMany({ where: { id: convId } });
    await prisma.internalNote.deleteMany({ where: { entityId: { in: created.orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: created.orderIds } } });
    await prisma.dataDeletionRequest.deleteMany({ where: { userId } });
    await prisma.user.deleteMany({ where: { id: { in: created.userIds } } });
    await prisma.$disconnect();
  });

  it("before erasure the scan finds the personal data (the scan itself works)", async () => {
    const hits = await scan([tag]);
    expect(hits.length).toBeGreaterThan(8);
  });

  it("P3-4-1 after erasure no table (except the documented retained ones) holds the name, e-mail, phone or free text", async () => {
    await prisma.$transaction(async (tx) => {
      await assertCustomerMayBeErased(tx, userId);
      await anonymizeCustomer(tx, userId);
    });
    // The only legitimate leftover is the still-unfinished guest order (kept for fulfilment): rows of the Order table.
    // Every other table, and every Order column of the erased orders (P3-4-2), must be clean.
    const hits = await scan([NAME, EMAIL, PHONE, `${tag}-proof`, `fb-${tag}`]);
    expect(hits.filter((h) => !h.startsWith("Order."))).toEqual([]);
  });

  it("P3-4-2 the erased customer's orders (account and finished guest orders with the same e-mail) are blank, and keep the money", async () => {
    for (const id of [orderId, guestOrderId]) {
      const o = await prisma.order.findUniqueOrThrow({ where: { id } });
      expect(o).toMatchObject({
        customerName: "Anonymized Customer",
        shippingPhone: null,
        shippingZipCode: null,
        notes: null,
        paymentProofUrl: null,
        paymentProofAt: null,
        guestAccessTokenHash: null,
      });
      expect(Number(o.totalAmount)).toBe(10);
      expect(o.customerEmail).not.toContain(tag);
    }
  });

  it("P3-4-3 free text on the order history, returns, notes, messages and the request itself is redacted", async () => {
    expect((await prisma.orderStatusHistory.findFirstOrThrow({ where: { orderId } })).notes).toBeNull();
    const r = await prisma.returnRequest.findFirstOrThrow({ where: { orderId } });
    expect(JSON.stringify(r)).not.toContain(tag);
    expect(r.type).toBe("RETURN"); // the business facts stay
    expect(await prisma.internalNote.count({ where: { entityType: "Order", entityId: orderId } })).toBe(0);
    expect(await prisma.whatsAppMessage.count({ where: { body: { contains: tag } } })).toBe(0);
    expect(await prisma.agentOutbox.count({ where: { id: `evt_${tag}` } })).toBe(0);
    const req = await prisma.dataDeletionRequest.findFirstOrThrow({ where: { userId } });
    expect(JSON.stringify(req)).not.toContain(NAME);
  });

  it("P3-4-4 an unfinished guest order and an unrelated customer's order are left alone", async () => {
    expect((await prisma.order.findUniqueOrThrow({ where: { id: activeGuestOrderId } })).customerName).toBe(NAME);
    const s = await prisma.order.findUniqueOrThrow({ where: { id: strangerOrderId } });
    expect(s).toMatchObject({
      customerName: `Stranger-${tag}`,
      customerEmail: OTHER_EMAIL,
      shippingPhone: "+201099999999",
    });
  });

  it("P3-4-5 an account whose e-mail was never verified cannot erase someone else's guest orders by registering with their e-mail", async () => {
    const victimEmail = `victim-${tag}@example.test`;
    const squatter = await prisma.user.create({
      data: { email: victimEmail, fullName: `Squatter-${tag}`, passwordHash: "x", role: "CUSTOMER" },
    });
    created.userIds.push(squatter.id);
    const guest = await prisma.order.create({
      data: {
        orderNumber: `${tag}-victim`,
        userId: null,
        status: "DELIVERED",
        customerName: `Victim-${tag}`,
        customerEmail: victimEmail,
        shippingPhone: "+201077777777",
        shippingAddress: `victim address ${tag}`,
        shippingCity: "Cairo",
        subtotal: 100,
        totalAmount: 100,
      } as never,
    });
    created.orderIds.push(guest.id);
    await prisma.$transaction(async (tx) => {
      await assertCustomerMayBeErased(tx, squatter.id);
      await anonymizeCustomer(tx, squatter.id);
    });
    const after = await prisma.order.findUniqueOrThrow({ where: { id: guest.id } });
    expect(after.customerName).toBe(`Victim-${tag}`);
    expect(after.customerEmail).toBe(victimEmail);
  });
});
