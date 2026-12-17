/**
 * Public (storefront) shape of catalog rows: staff user ids (createdById / updatedById) and the
 * soft-delete marker are internal and are never sent to the public API. The admin routes keep
 * the full rows.
 */
const INTERNAL_KEYS = ["createdById", "updatedById", "deletedAt"] as const;

type Internal = (typeof INTERNAL_KEYS)[number];

export type PublicRow<T> = Omit<T, Internal>;

export function stripInternalFields<T extends object>(row: T): PublicRow<T> {
  const copy = { ...row } as Record<string, unknown>;
  for (const key of INTERNAL_KEYS) delete copy[key];
  return copy as PublicRow<T>;
}

type WithCategory = { category?: object | null };

export function toPublicProduct<T extends object & WithCategory>(product: T) {
  const publicProduct = stripInternalFields(product) as PublicRow<T> & WithCategory;
  if (product.category) publicProduct.category = stripInternalFields(product.category);
  return publicProduct;
}

/**
 * RIV-REV-084: removes the internal keys at EVERY depth (collections -> join rows -> products -> category / variants /
 * images ...). Dates and other non-plain values are left as they are. Use for responses that nest catalog rows.
 */
export function stripInternalFieldsDeep<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripInternalFieldsDeep(v)) as unknown as T;
  if (value === null || typeof value !== "object" || value instanceof Date) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value; // Decimal, Buffer ... stay untouched
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if ((INTERNAL_KEYS as readonly string[]).includes(key)) continue;
    out[key] = stripInternalFieldsDeep(v);
  }
  return out as T;
}
