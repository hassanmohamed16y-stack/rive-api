import { Injectable, Logger } from "@nestjs/common";
import { createHash } from "crypto";
import { OrderStatus, PaymentStatus } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Meta Conversions API: one server-side `Purchase` per PAID order whose customer gave ads consent.
 *
 * - Off unless META_CAPI_ENABLED=true and the pixel id + access token are set.
 * - No explicit consent (Order.adsConsent) => nothing is sent. Cash on delivery only counts once the cash is collected (paymentStatus PAID).
 * - Personal data is normalised and SHA-256 hashed here; the raw e-mail / phone never leave the server.
 * - event_id is `purchase-<orderNumber>`, the id the browser pixel uses, so Meta de-duplicates the two.
 * - One event per order: Order.metaPurchaseSentAt is set after Meta accepts it; Order.metaPurchaseAttemptAt is a short claim so two sweeps never send at once.
 * - Never affects an order or a payment: it runs from its own sweep, catches everything and logs a WARN with no customer data.
 * - A refusal for good (4xx other than 429) sets Order.metaPurchaseRejectedAt: that order is never tried again and cannot crowd out new ones.
 * - A refund or cancel after the event was sent sends nothing (Meta has no refund event in this integration).
 */

const SWEEP_LIMIT = 50;
const CLAIM_TTL_MS = 5 * 60_000;
/** Meta rejects events older than 7 days. */
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const TIMEOUT_MS = 5_000;
const ATTEMPTS = 3;
const NOT_SENT_STATUSES: OrderStatus[] = [OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.EXPIRED];

export const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/** Lower-case, trimmed; null when it does not look like an address. */
export function normalizeEmailForMeta(email?: string | null): string | null {
  const v = (email ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

/** Digits only, international format without "+" (Egypt: 20 + number without the leading 0). */
export function normalizePhoneForMeta(phone?: string | null): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  const m = digits.match(/^(?:0020|20|0)?(1[0125]\d{8})$/);
  return m ? `20${m[1]}` : null;
}

export type CapiOrder = {
  id: string;
  orderNumber: string;
  customerEmail: string | null;
  shippingPhone: string | null;
  totalAmount: { toString(): string } | number | string;
  updatedAt: Date;
};

export function buildPurchaseEvent(order: CapiOrder, siteUrl: string, now = new Date()) {
  const email = normalizeEmailForMeta(order.customerEmail);
  const phone = normalizePhoneForMeta(order.shippingPhone);
  const at = Math.min(order.updatedAt.getTime(), now.getTime());
  return {
    event_name: "Purchase",
    event_time: Math.floor(at / 1000),
    event_id: `purchase-${order.orderNumber}`,
    action_source: "website",
    event_source_url: `${siteUrl}/checkout`,
    user_data: {
      ...(email ? { em: [sha256Hex(email)] } : {}),
      ...(phone ? { ph: [sha256Hex(phone)] } : {}),
    },
    custom_data: { currency: "EGP", value: Number(order.totalAmount.toString()) },
  };
}

@Injectable()
export class MetaCapiService {
  private readonly logger = new Logger(MetaCapiService.name);

  constructor(private readonly prisma: PrismaService) {}

  isEnabled(): boolean {
    return (
      process.env.META_CAPI_ENABLED === "true" &&
      !!process.env.META_PIXEL_ID?.trim() &&
      !!process.env.META_CAPI_ACCESS_TOKEN?.trim()
    );
  }

  private siteUrl(): string {
    return (process.env.FRONTEND_URL ?? "").split(",")[0].trim().replace(/\/+$/, "");
  }

  private endpoint(): string {
    const base = (process.env.META_CAPI_BASE_URL?.trim() || "https://graph.facebook.com/v21.0").replace(/\/+$/, "");
    return `${base}/${encodeURIComponent(process.env.META_PIXEL_ID!.trim())}/events`;
  }

  /** Sends the pending Purchase events. Never throws. Returns how many Meta accepted. */
  async sweep(now = new Date()): Promise<{ enabled: boolean; sent: number; failed: number }> {
    if (!this.isEnabled()) return { enabled: false, sent: 0, failed: 0 };
    let sent = 0;
    let failed = 0;
    try {
      const rows = await this.prisma.order.findMany({
        where: {
          adsConsent: true,
          paymentStatus: PaymentStatus.PAID,
          status: { notIn: NOT_SENT_STATUSES },
          deletedAt: null,
          metaPurchaseSentAt: null,
          metaPurchaseRejectedAt: null,
          updatedAt: { gte: new Date(now.getTime() - MAX_AGE_MS) },
          OR: [
            { metaPurchaseAttemptAt: null },
            { metaPurchaseAttemptAt: { lt: new Date(now.getTime() - CLAIM_TTL_MS) } },
          ],
        },
        orderBy: { updatedAt: "asc" },
        take: SWEEP_LIMIT,
        select: {
          id: true,
          orderNumber: true,
          customerEmail: true,
          shippingPhone: true,
          totalAmount: true,
          updatedAt: true,
        },
      });
      for (const order of rows) {
        if (await this.sendOne(order, now)) sent++;
        else failed++;
      }
    } catch {
      this.logger.warn("Meta CAPI sweep failed");
    }
    return { enabled: true, sent, failed };
  }

  private async sendOne(order: CapiOrder, now: Date): Promise<boolean> {
    try {
      const claim = await this.prisma.order.updateMany({
        where: {
          id: order.id,
          metaPurchaseSentAt: null,
          metaPurchaseRejectedAt: null,
          OR: [
            { metaPurchaseAttemptAt: null },
            { metaPurchaseAttemptAt: { lt: new Date(now.getTime() - CLAIM_TTL_MS) } },
          ],
        },
        data: { metaPurchaseAttemptAt: now },
      });
      if (claim.count !== 1) return false; // another sweep owns it (or it was sent meanwhile)
      const body: Record<string, unknown> = {
        data: [buildPurchaseEvent(order, this.siteUrl(), now)],
        access_token: process.env.META_CAPI_ACCESS_TOKEN!.trim(),
      };
      const testCode = process.env.META_CAPI_TEST_EVENT_CODE?.trim();
      if (testCode) body.test_event_code = testCode;
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const status = await this.post(body);
        if (status >= 200 && status < 300) {
          await this.prisma.order.update({ where: { id: order.id }, data: { metaPurchaseSentAt: new Date() } });
          return true;
        }
        if (status >= 400 && status < 500 && status !== 429) {
          await this.prisma.order.update({ where: { id: order.id }, data: { metaPurchaseRejectedAt: new Date() } });
          this.logger.warn(`Meta CAPI rejected order ${order.id} (HTTP ${status}); not retried`);
          return false;
        }
        if (attempt < ATTEMPTS) await new Promise((r) => setTimeout(r, 200 * attempt));
      }
      this.logger.warn(`Meta CAPI failed for order ${order.id}; the next sweep retries`);
    } catch {
      this.logger.warn(`Meta CAPI failed for order ${order.id}; the next sweep retries`);
    }
    return false;
  }

  /** HTTP status, or 0 on a network error / timeout. The response body is never read or logged. */
  private async post(body: Record<string, unknown>): Promise<number> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(this.endpoint(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      return res.status;
    } catch {
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }
}
