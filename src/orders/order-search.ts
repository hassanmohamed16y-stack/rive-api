import { Prisma } from "../generated/prisma/client";

/**
 * The admin order search rule, shared by the list (GET /admin/orders) and the export (GET /admin/orders/export), so a
 * file exported "with the current filters" contains exactly what the filtered list shows (RIV-REV-034).
 */
export function buildOrderSearchWhere(search?: string): Prisma.OrderWhereInput[] | null {
  const text = search?.trim();
  if (!text) return null;
  // Phone numbers: match the last 10 digits so 01xxxxxxxxx, +201xxxxxxxxx and spaces all work.
  const digits = text.replace(/\D/g, "");
  const phoneTail = digits.length >= 6 ? digits.slice(-10) : null;
  return [
    { orderNumber: { contains: text, mode: "insensitive" } },
    { customerName: { contains: text, mode: "insensitive" } },
    { customerEmail: { contains: text, mode: "insensitive" } },
    ...(phoneTail ? [{ shippingPhone: { contains: phoneTail } }] : []),
  ];
}
