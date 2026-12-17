import { Prisma } from "../generated/prisma/client";

/**
 * P2b-S1-009 / P2b-S1-004: what the PUBLIC order routes (create, read, cancel) send back.
 *
 * It is an explicit allow-list, never the raw database row: no internal ids (`updatedById`, `userId`), no payment
 * provider references (`paymob*`, `paymentSessionId`), no `idempotencyKey`, no marketing/UTM fields, no nested
 * product rows. The guest access token is the customer's own bearer credential: it is returned ONLY by order
 * creation (`includeGuestToken`), exactly once, to the buyer; reading or cancelling an order never returns it, so
 * staff who may read an order cannot lift it either.
 */
type OrderRow = Prisma.OrderGetPayload<{
  include: { items: { include: { productVariant: { include: { product: true } } } } };
}>;

type Money = Prisma.Decimal | string | number;

export interface CustomerOrderItemView {
  id: string;
  productVariantId: string;
  quantity: number;
  unitPrice: Money;
  price: Money;
  totalPrice: Money;
  productName: string;
  size: string | null;
  colorHex: string | null;
  productVariant: {
    size: string | null;
    colorHex: string | null;
    product: { name: string; slug: string | null };
  };
}

export interface CustomerOrderView {
  id: string;
  orderNumber: string;
  status: OrderRow["status"];
  paymentStatus: OrderRow["paymentStatus"];
  paymentMethod: OrderRow["paymentMethod"];
  subtotal: Money;
  discount: Money;
  shippingFee: Money;
  codFee: Money;
  totalAmount: Money;
  couponCode: string | null;
  customerName: string | null;
  customerEmail: string | null;
  shippingAddress: string | null;
  shippingCity: string | null;
  shippingCountry: string | null;
  shippingPhone: string | null;
  shippingZipCode: string | null;
  carrier: string | null;
  trackingNumber: string | null;
  trackingUrl: string | null;
  notes: string | null;
  paymentProofUrl: string | null;
  paymentProofAt: Date | null;
  reservationExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  items: CustomerOrderItemView[];
  /** Present ONLY on the response that creates (or idempotently replays) a guest order. */
  guestAccessToken?: string;
}

type OrderRowLike = Pick<OrderRow, "id" | "orderNumber" | "status" | "paymentStatus" | "paymentMethod"> &
  Partial<Omit<OrderRow, "items">> & { items?: OrderRow["items"] };

export function toCustomerOrderView(
  order: OrderRowLike,
  options: { includeGuestToken?: string | null } = {},
): CustomerOrderView {
  const view: CustomerOrderView = {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: order.paymentStatus,
    paymentMethod: order.paymentMethod,
    subtotal: order.subtotal as Money,
    discount: order.discount as Money,
    shippingFee: order.shippingFee as Money,
    codFee: order.codFee as Money,
    totalAmount: order.totalAmount as Money,
    couponCode: order.couponCode ?? null,
    customerName: order.customerName ?? null,
    customerEmail: order.customerEmail ?? null,
    shippingAddress: order.shippingAddress ?? null,
    shippingCity: order.shippingCity ?? null,
    shippingCountry: order.shippingCountry ?? null,
    shippingPhone: order.shippingPhone ?? null,
    shippingZipCode: order.shippingZipCode ?? null,
    carrier: order.carrier ?? null,
    trackingNumber: order.trackingNumber ?? null,
    trackingUrl: order.trackingUrl ?? null,
    notes: order.notes ?? null,
    paymentProofUrl: order.paymentProofUrl ?? null,
    paymentProofAt: order.paymentProofAt ?? null,
    reservationExpiresAt: order.reservationExpiresAt ?? null,
    createdAt: order.createdAt as Date,
    updatedAt: order.updatedAt as Date,
    items: (order.items ?? []).map((item) => ({
      id: item.id,
      productVariantId: item.productVariantId,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      price: item.unitPrice,
      totalPrice: item.totalPrice,
      productName: item.productVariant?.product?.name ?? "",
      size: item.productVariant?.size ?? null,
      colorHex: item.productVariant?.colorHex ?? null,
      productVariant: {
        size: item.productVariant?.size ?? null,
        colorHex: item.productVariant?.colorHex ?? null,
        product: {
          name: item.productVariant?.product?.name ?? "",
          slug: item.productVariant?.product?.slug ?? null,
        },
      },
    })),
  };
  if (options.includeGuestToken) view.guestAccessToken = options.includeGuestToken;
  return view;
}
