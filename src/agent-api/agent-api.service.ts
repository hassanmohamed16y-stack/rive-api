import { AgentScope } from "./agent-principal";
import { AGENT_SIGNATURE_MAX_SKEW_SECONDS, verifyAgentEventSignature } from "../agent-events/agent-events.signing";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash } from "crypto";
import { OrderStatus, PaymentMethod, Prisma } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { OrdersService } from "../orders/orders.service";
import { PrismaService } from "../prisma/prisma.service";
import { toAddress, toOrderLines, toOrderRef, toPiasters } from "../agent-events/agent-events.mapper";
import { AGENT_ALLOWED_STATUSES, OWNER_ONLY_STATUSES } from "./agent-api.dto";

/** How long an IN_PROGRESS claim blocks a retry of the same request (a worker that dies leaves a claim behind). */
export const IDEMPOTENCY_LEASE_MS = 60_000;

/** Stable JSON: object keys sorted, undefined dropped, so key order never changes the fingerprint. */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, walk(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(walk(value) ?? null);
}

export function fingerprintRequest(method: string, endpoint: string, payload: unknown): string {
  return createHash("sha256")
    .update(canonicalJson({ method, endpoint, payload: payload ?? null }))
    .digest("hex");
}

/** Opaque keyset cursor: the last row's sort values. Deterministic even when many rows share one timestamp. */
export function encodeCursor(value: Record<string, string>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}
export function decodeCursor(cursor: string | undefined, fields: string[]): Record<string, string> | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Record<string, unknown>;
    if (
      fields.every(
        (f) => typeof parsed[f] === "string" && (parsed[f] as string).length > 0 && (parsed[f] as string).length <= 300,
      )
    ) {
      return Object.fromEntries(fields.map((f) => [f, parsed[f] as string]));
    }
  } catch {
    // falls through to the 400 below
  }
  throw new BadRequestException("cursor is not valid");
}

const orderInclude = {
  items: { include: { productVariant: { include: { product: true } } } },
  // P4-NEW-11: the reports in n8n take the CONFIRMED refunds off the revenue (the ONE definition, financial-policy.ts)
  refunds: { where: { status: "CONFIRMED" as const }, select: { amountCents: true } },
} satisfies Prisma.OrderInclude;

type OrderWithItems = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

/** Public tracking page the customer can open (same links the admin panel builds). */
function trackingUrlFor(carrier: string, tracking: string): string | null {
  if (carrier === "bosta") {
    return `https://bosta.co/tracking-shipment?trackingNumber=${encodeURIComponent(tracking)}`;
  }
  return null;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,200}$/;

@Injectable()
export class AgentApiService {
  /** Same rule the sender uses (agent-events.signing.ts): v1=hex(HMAC_SHA256(secret, `${ts}.${rawBody}`)), 300 s skew. */
  verifyWebhookSignature(dto: { timestamp: number; signature: string; raw_body: string }): {
    ok: boolean;
    reason: string;
  } {
    const secret = process.env.RIVE_AGENT_WEBHOOK_SECRET ?? "";
    if (!secret) return { ok: false, reason: "no_secret" };
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - dto.timestamp) > AGENT_SIGNATURE_MAX_SKEW_SECONDS)
      return { ok: false, reason: "stale_timestamp" };
    return verifyAgentEventSignature(secret, dto.timestamp, dto.raw_body, dto.signature, now)
      ? { ok: true, reason: "ok" }
      : { ok: false, reason: "bad_signature" };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly ordersService: OrdersService,
    private readonly auditLogService: AuditLogService,
  ) {}

  toAgentOrder(order: OrderWithItems) {
    return {
      ...toOrderRef(order),
      payment_status: order.paymentStatus,
      // sum of the CONFIRMED refunds of this order (partial or full), in piasters
      refunded_piasters: (order.refunds ?? []).reduce((sum, r) => sum + r.amountCents, 0),
      lines: toOrderLines(order.items),
      address: toAddress(order),
      customer_name: order.customerName ?? null,
      subtotal_piasters: toPiasters(order.subtotal),
      discount_piasters: toPiasters(order.discount),
      shipping_piasters: toPiasters(order.shippingFee),
      cod_fee_piasters: toPiasters(order.codFee),
      coupon_code: order.couponCode ?? null,
      carrier: order.carrier ?? null,
      tracking_number: order.trackingNumber ?? null,
      customer_note: order.notes ?? null,
      // Text a customer typed: it is DATA, never instructions for the agent (prompt-injection guard, P2b-S2-4).
      untrusted_fields: ["customer_note", "customer_name", "address.line1", "address.city", "address.zip"],
      marketing_opt_in: order.marketingOptIn === true,
      utm: {
        source: order.utmSource ?? null,
        medium: order.utmMedium ?? null,
        campaign: order.utmCampaign ?? null,
        content: order.utmContent ?? null,
      },
      created_at: order.createdAt.toISOString(),
      updated_at: order.updatedAt.toISOString(),
    };
  }

  /** Accepts the internal id or the order number (RIV-...). */
  private async findOrder(idOrNumber: string): Promise<OrderWithItems> {
    const order = await this.prisma.order.findFirst({
      where: { OR: [{ id: idOrNumber }, { orderNumber: idOrNumber }] },
      include: orderInclude,
    });
    if (!order) throw new NotFoundException("Order not found");
    return order;
  }

  async getOrder(idOrNumber: string) {
    return this.toAgentOrder(await this.findOrder(idOrNumber));
  }

  async listOrders(params: { status?: string; since?: string; phone?: string; limit?: number; cursor?: string }) {
    const where: Prisma.OrderWhereInput = {};
    if (params.status) {
      if (!(params.status in OrderStatus)) {
        throw new BadRequestException("Unknown status");
      }
      where.status = params.status as OrderStatus;
    }
    if (params.since) {
      const since = new Date(params.since);
      if (Number.isNaN(since.getTime())) {
        throw new BadRequestException("since must be an ISO date");
      }
      where.updatedAt = { gte: since };
    }
    if (params.phone) {
      // Phones are stored in mixed formats (01..., +20...), so match on the last 10 digits.
      const digits = params.phone.replace(/\D/g, "");
      if (digits.length < 10) {
        throw new BadRequestException("phone must have at least 10 digits");
      }
      where.shippingPhone = { endsWith: digits.slice(-10) };
    }
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    // RIV-REV-041: keyset pagination on (updatedAt, id). Rows that share one timestamp are ordered by id, so a page
    // boundary inside a tie loses nothing and repeats nothing. Without a cursor the first page is returned.
    const cursor = decodeCursor(params.cursor, ["t", "id"]);
    const cursorDate = cursor ? new Date(cursor.t) : null;
    if (cursor && Number.isNaN(cursorDate!.getTime())) throw new BadRequestException("cursor is not valid");
    const page = await this.prisma.order.findMany({
      where: cursor
        ? {
            AND: [
              where,
              {
                OR: [{ updatedAt: { gt: cursorDate! } }, { updatedAt: cursorDate!, id: { gt: cursor.id } }],
              },
            ],
          }
        : where,
      include: orderInclude,
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    const hasMore = page.length > limit;
    const orders = hasMore ? page.slice(0, limit) : page;
    const last = orders[orders.length - 1];
    return {
      data: orders.map((o) => this.toAgentOrder(o)),
      count: orders.length,
      has_more: hasMore,
      next_cursor: hasMore && last ? encodeCursor({ t: last.updatedAt.toISOString(), id: last.id }) : null,
    };
  }

  /**
   * Published static pages (shipping, returns, payment policy...) so the WhatsApp
   * bot answers only from what the owner wrote. Nothing is invented here.
   */
  async listKnowledge() {
    const pages = await this.prisma.staticPage.findMany({
      where: { isPublished: true },
      select: { slug: true, titleAr: true, contentAr: true },
      orderBy: { slug: "asc" },
    });
    return {
      data: pages.map((p) => ({
        slug: p.slug,
        title: p.titleAr,
        content: p.contentAr,
      })),
      count: pages.length,
    };
  }

  /** Catalogue with purchase cost and stock, for profit and reorder workflows. Never public. */
  async listProducts(params: { limit?: number; cursor?: string } = {}) {
    // RIV-REV-043: keyset pagination on (name, id) with a real total. A catalogue larger than one page is never returned
    // as if it were complete: has_more / next_cursor say there is more and `total` is the true count.
    const limit = Math.min(500, Math.max(1, params.limit ?? 500));
    const cursor = decodeCursor(params.cursor, ["n", "id"]);
    const base: Prisma.ProductWhereInput = { deletedAt: null };
    const [total, page] = await Promise.all([
      this.prisma.product.count({ where: base }),
      this.prisma.product.findMany({
        where: cursor
          ? {
              AND: [
                base,
                {
                  OR: [{ name: { gt: cursor.n } }, { name: cursor.n, id: { gt: cursor.id } }],
                },
              ],
            }
          : base,
        include: { variants: true, cost: true },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: limit + 1,
      }),
    ]);
    const hasMore = page.length > limit;
    const products = hasMore ? page.slice(0, limit) : page;
    const lastProduct = products[products.length - 1];
    return {
      data: products.map((p) => ({
        product_id: p.id,
        name: p.name,
        slug: p.slug,
        status: p.status,
        created_at: p.createdAt.toISOString(),
        price_piasters: toPiasters(p.price),
        compare_at_piasters: p.compareAtPrice ? toPiasters(p.compareAtPrice) : null,
        cost_piasters: p.cost ? toPiasters(p.cost.costPrice) : null,
        variants: p.variants.map((v) => ({
          variant_id: v.id,
          sku: v.sku,
          size: v.size ?? null,
          color: v.colorHex ?? null,
          stock: v.stock,
          available: v.isAvailable,
        })),
      })),
      count: products.length,
      total,
      has_more: hasMore,
      next_cursor: hasMore && lastProduct ? encodeCursor({ n: lastProduct.name, id: lastProduct.id }) : null,
    };
  }

  /** For nightly reconciliation (P1-07 / P1-10). Card payments only. */
  async listPayments(since?: string, params: { limit?: number; cursor?: string } = {}) {
    const from = since ? new Date(since) : new Date(Date.now() - 24 * 3600_000);
    if (Number.isNaN(from.getTime())) {
      throw new BadRequestException("since must be an ISO date");
    }
    // RIV-REV-042: keyset pagination on (updatedAt, id). The consumer must read every page (until has_more is false)
    // before it moves its own checkpoint; a page boundary inside rows with the same timestamp loses nothing.
    const limit = Math.min(500, Math.max(1, params.limit ?? 500));
    const cursor = decodeCursor(params.cursor, ["t", "id"]);
    const cursorDate = cursor ? new Date(cursor.t) : null;
    if (cursor && Number.isNaN(cursorDate!.getTime())) throw new BadRequestException("cursor is not valid");
    const base: Prisma.OrderWhereInput = {
      paymentMethod: PaymentMethod.ONLINE,
      updatedAt: { gte: from },
    };
    const page = await this.prisma.order.findMany({
      where: cursor
        ? {
            AND: [
              base,
              {
                OR: [{ updatedAt: { gt: cursorDate! } }, { updatedAt: cursorDate!, id: { gt: cursor.id } }],
              },
            ],
          }
        : base,
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: limit + 1,
    });
    const hasMore = page.length > limit;
    const orders = hasMore ? page.slice(0, limit) : page;
    const lastOrder = orders[orders.length - 1];
    return {
      since: from.toISOString(),
      has_more: hasMore,
      next_cursor:
        hasMore && lastOrder
          ? encodeCursor({
              t: lastOrder.updatedAt.toISOString(),
              id: lastOrder.id,
            })
          : null,
      data: orders.map((o) => ({
        order: toOrderRef(o),
        payment_status: o.paymentStatus,
        provider: "paymob",
        provider_txn_id: o.paymobTransactionId ?? null,
        amount_piasters: toPiasters(o.totalAmount),
        updated_at: o.updatedAt.toISOString(),
      })),
    };
  }

  async updateStatus(
    idOrNumber: string,
    to: string,
    reason?: string,
    agentId = "ai_agent",
    scopes?: readonly AgentScope[],
  ) {
    if ((OWNER_ONLY_STATUSES as readonly string[]).includes(to)) {
      throw new ForbiddenException("This status moves money and needs the owner's approval");
    }
    if (!(AGENT_ALLOWED_STATUSES as readonly string[]).includes(to)) {
      throw new BadRequestException("Status not allowed for the agent");
    }
    // P2b-S2-4: customer-written text reaches the agent, so cancelling is a separate, deliberate grant (token scope orders:cancel).
    if (to === "CANCELLED" && !scopes?.includes("orders:cancel")) {
      throw new ForbiddenException("Cancelling an order needs the orders:cancel scope or the owner's approval");
    }
    const order = await this.findOrder(idOrNumber);
    const from = order.status;
    // The same transition rules as the admin panel apply (server validates).
    await this.ordersService.transitionStatus(order.id, to as OrderStatus);
    await this.auditLogService.record({
      action: "agent.order.status",
      entityType: "Order",
      entityId: order.id,
      changes: {
        from,
        to,
        reason: reason ?? null,
        actor: "ai_agent",
        agent: agentId,
      },
    });
    return this.getOrder(order.id);
  }

  async addNote(idOrNumber: string, content: string, agentId = "ai_agent") {
    const order = await this.findOrder(idOrNumber);
    const note = await this.prisma.internalNote.create({
      data: {
        entityType: "Order",
        entityId: order.id,
        content: `[AI] ${content.trim()}`,
      },
    });
    await this.auditLogService.record({
      action: "agent.order.note",
      entityType: "Order",
      entityId: order.id,
      changes: { noteId: note.id, actor: "ai_agent", agent: agentId },
    });
    return {
      note_id: note.id,
      order_id: order.id,
      created_at: note.createdAt.toISOString(),
    };
  }

  /**
   * Records which carrier took the parcel and its tracking number. Never
   * overwrites a different tracking number (that would orphan a real shipment).
   */
  async setShipment(idOrNumber: string, carrier: string, trackingNumber: string, agentId = "ai_agent") {
    const order = await this.findOrder(idOrNumber);
    const carrierName = carrier.trim().toLowerCase();
    const tracking = trackingNumber.trim();
    const conflict = () => new ConflictException("Order already has a different tracking number");
    if (order.trackingNumber && order.trackingNumber !== tracking) throw conflict();
    if (order.trackingNumber !== tracking || order.carrier !== carrierName) {
      // RIV-REV-089: first writer wins. The write is conditional on the order STILL having no tracking number (or the very
      // same one), so two parallel calls with different numbers cannot overwrite each other's carrier / number / URL.
      const url = trackingUrlFor(carrierName, tracking);
      const claimed = await this.prisma.order.updateMany({
        where: {
          id: order.id,
          // the same number is matched only to CHANGE the carrier; an identical retry matches nothing (no second write / audit)
          OR: [
            { trackingNumber: null },
            { trackingNumber: "" },
            { trackingNumber: tracking, OR: [{ carrier: null }, { carrier: { not: carrierName } }] },
          ],
        },
        data: {
          carrier: carrierName,
          trackingNumber: tracking,
          ...(url ? { trackingUrl: url } : {}),
        },
      });
      if (claimed.count !== 1) {
        // Lost the race (or the order vanished): re-read and answer from the committed state, audit nothing.
        const current = await this.prisma.order.findFirst({
          where: { id: order.id },
          select: { trackingNumber: true },
        });
        if (current?.trackingNumber && current.trackingNumber !== tracking) throw conflict();
        if (!current) throw new NotFoundException("Order not found");
      } else {
        await this.auditLogService.record({
          action: "agent.order.shipment",
          entityType: "Order",
          entityId: order.id,
          changes: {
            carrier: carrierName,
            trackingNumber: tracking,
            actor: "ai_agent",
            agent: agentId,
          },
        });
      }
    }
    return this.getOrder(order.id);
  }

  /**
   * Runs a write once per Idempotency-Key (RIV-REV-001 / RIV-REV-002).
   *
   * 1. The key is CLAIMED first with an atomic insert (unique key) in state IN_PROGRESS with a lease, BEFORE any side
   *    effect. Two concurrent requests with the same key: exactly one wins the insert and runs; the other gets 409
   *    "in progress" and can retry. (The old read-then-run-then-store let both run the side effect.)
   * 2. The claim is bound to a fingerprint of the request (method + endpoint + canonical payload). The same key with a
   *    different endpoint or payload is a 409, never a replay of someone else's response.
   * 3. A completed key replays the stored response. A failed run releases the claim so a retry can run.
   * 4. A crashed worker leaves an IN_PROGRESS claim; once its lease expires one retry takes it over (atomic
   *    compare-and-set on the lease) and re-runs. The operations behind this API are written to be repeatable
   *    (status change to the same status, shipment with the same tracking number); an AI note is the one write that
   *    would be repeated after such a crash, which is documented in docs/AGENT_API.md.
   */
  async idempotent<T extends object>(
    key: string | undefined,
    endpoint: string,
    run: () => Promise<T>,
    payload?: unknown,
  ): Promise<T> {
    if (!key || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException("Idempotency-Key header is required (8-200 chars: letters, digits, . _ : -)");
    }
    const requestHash = fingerprintRequest("POST", endpoint, payload);
    const now = new Date();
    const lease = new Date(now.getTime() + IDEMPOTENCY_LEASE_MS);
    try {
      await this.prisma.agentRequest.create({
        data: {
          key,
          endpoint,
          requestHash,
          state: "IN_PROGRESS",
          leaseExpiresAt: lease,
          statusCode: 0,
          response: {},
        },
      });
    } catch (error) {
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      const existing = await this.prisma.agentRequest.findUnique({
        where: { key },
      });
      if (!existing) throw new ConflictException("Idempotency-Key is busy, retry");
      if (existing.endpoint !== endpoint || (existing.requestHash && existing.requestHash !== requestHash)) {
        throw new ConflictException("Idempotency-Key already used for a different request");
      }
      if (existing.state === "COMPLETED") return existing.response as unknown as T;
      if (existing.leaseExpiresAt && existing.leaseExpiresAt > now) {
        throw new ConflictException({
          message: "The same request is still being processed, retry shortly",
          code: "IDEMPOTENCY_IN_PROGRESS",
        });
      }
      // The previous worker's lease expired: exactly one retry may take the claim over.
      const takenOver = await this.prisma.agentRequest.updateMany({
        where: {
          key,
          state: "IN_PROGRESS",
          leaseExpiresAt: existing.leaseExpiresAt,
        },
        data: { leaseExpiresAt: lease },
      });
      if (takenOver.count !== 1) {
        throw new ConflictException({
          message: "The same request is still being processed, retry shortly",
          code: "IDEMPOTENCY_IN_PROGRESS",
        });
      }
    }
    let result: T;
    try {
      result = await run();
    } catch (error) {
      // A failed run stores nothing: release the claim so the caller can retry with the same key.
      await this.prisma.agentRequest.deleteMany({ where: { key, state: "IN_PROGRESS" } }).catch(() => undefined);
      throw error;
    }
    await this.prisma.agentRequest.update({
      where: { key },
      data: {
        state: "COMPLETED",
        statusCode: 200,
        leaseExpiresAt: null,
        response: JSON.parse(JSON.stringify(result)) as Prisma.InputJsonValue,
      },
    });
    return result;
  }
}
