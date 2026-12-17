import { PaymentMethod } from "../generated/prisma/client";

/**
 * B2. A repeated idempotency key is a retry of ONE order. It may replay the original order only when
 * the request describes the same order: same basket, same quantities, same customer and delivery
 * details, same coupon and payment method. The comparison is against what the first request stored,
 * so no new column is needed and nothing the client sends about prices is ever trusted.
 *
 * Not compared: prices (always computed by the server), attribution (UTM), the order's status.
 * Compared only when the request carries them: country and zip code (the server may default them).
 */

type StoredItem = { productVariantId: string; quantity: number };

export type StoredOrderForIdempotency = {
  customerName: string | null;
  customerEmail: string | null;
  shippingAddress: string | null;
  shippingCity: string | null;
  shippingCountry?: string | null;
  shippingZipCode?: string | null;
  notes: string | null;
  marketingOptIn?: boolean | null;
  paymentMethod: PaymentMethod;
  couponCode?: string | null;
  items: StoredItem[];
};

export type RequestedOrderForIdempotency = {
  customerName?: string | null;
  customerEmail?: string | null;
  shippingAddress?: string | null;
  shippingCity?: string | null;
  shippingCountry?: string | null;
  shippingZipCode?: string | null;
  notes?: string | null;
  marketingOptIn?: boolean | null;
  paymentMethod?: PaymentMethod | null;
  couponCode?: string | null;
  items?: StoredItem[] | null;
};

/** Text compared without surrounding spaces; empty and missing are the same thing. */
const text = (value: string | null | undefined): string => (value ?? "").trim();
/** E-mail addresses are case-insensitive. */
const email = (value: string | null | undefined): string => text(value).toLowerCase();
/** Coupon codes are case-insensitive. */
const code = (value: string | null | undefined): string => text(value).toUpperCase();

/** variantId -> total quantity, so the order of the lines never matters. */
function basket(items: StoredItem[] | null | undefined): Map<string, number> {
  const lines = new Map<string, number>();
  for (const item of items ?? []) {
    lines.set(item.productVariantId, (lines.get(item.productVariantId) ?? 0) + Number(item.quantity));
  }
  return lines;
}

function sameBasket(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [variantId, quantity] of a) {
    if (b.get(variantId) !== quantity) return false;
  }
  return true;
}

/** True when `requested` describes the order that `stored` was created from. */
export function idempotencyPayloadMatches(
  stored: StoredOrderForIdempotency,
  requested: RequestedOrderForIdempotency,
): boolean {
  if (!sameBasket(basket(stored.items), basket(requested.items))) return false;
  if (text(stored.customerName) !== text(requested.customerName)) return false;
  if (email(stored.customerEmail) !== email(requested.customerEmail)) return false;
  if (text(stored.shippingAddress) !== text(requested.shippingAddress)) return false;
  if (text(stored.shippingCity) !== text(requested.shippingCity)) return false;
  if (text(stored.notes) !== text(requested.notes)) return false;
  if (code(stored.couponCode) !== code(requested.couponCode)) return false;
  if ((requested.paymentMethod ?? PaymentMethod.ONLINE) !== stored.paymentMethod) return false;
  if ((requested.marketingOptIn === true) !== (stored.marketingOptIn === true)) return false;
  if (requested.shippingCountry !== undefined && requested.shippingCountry !== null) {
    if (text(stored.shippingCountry) !== text(requested.shippingCountry)) return false;
  }
  if (requested.shippingZipCode !== undefined && requested.shippingZipCode !== null) {
    if (text(stored.shippingZipCode) !== text(requested.shippingZipCode)) return false;
  }
  return true;
}

/** Machine-readable code of the 409 answer. The message never says which part differed. */
export const IDEMPOTENCY_KEY_CONFLICT = "IDEMPOTENCY_KEY_CONFLICT";
