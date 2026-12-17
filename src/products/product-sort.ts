import { Prisma } from "../generated/prisma/client";

/**
 * Public product list sorting (GET /products?sortBy=...&sortOrder=...).
 *
 * Only these fields can be sorted by. The request value is mapped through this table, so a client
 * can never choose an arbitrary Prisma field. The storefront offers: price (asc / desc) and name.
 */
export const PRODUCT_SORT_FIELDS = ["createdAt", "price", "name", "displayOrder"] as const;
export type ProductSortField = (typeof PRODUCT_SORT_FIELDS)[number];

export const SORT_ORDERS = ["asc", "desc"] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

/** The order of the public list when no sort is asked for: the shop's own order, then newest first. */
export const DEFAULT_PRODUCT_ORDER: Prisma.ProductOrderByWithRelationInput[] = [
  { displayOrder: "asc" },
  { createdAt: "desc" },
  { id: "asc" },
];

const TIE_BREAKERS: Array<{ field: string; order: Prisma.ProductOrderByWithRelationInput }> = [
  { field: "displayOrder", order: { displayOrder: "asc" } },
  { field: "createdAt", order: { createdAt: "desc" } },
  { field: "id", order: { id: "asc" } },
];

/**
 * The `orderBy` of the database query. The requested field comes first, then the default order as
 * tie-breakers ending in the unique `id`, so two products never share a position and pages of the
 * same query never repeat or skip a product. The default direction is ascending.
 */
export function buildProductOrderBy(
  sortBy?: ProductSortField,
  sortOrder?: SortOrder,
): Prisma.ProductOrderByWithRelationInput[] {
  if (sortBy === undefined) return DEFAULT_PRODUCT_ORDER;
  if (!(PRODUCT_SORT_FIELDS as readonly string[]).includes(sortBy)) {
    throw new Error(`Unsupported product sort field: ${String(sortBy)}`);
  }
  const direction: SortOrder = sortOrder ?? "asc";
  if (!(SORT_ORDERS as readonly string[]).includes(direction)) {
    throw new Error(`Unsupported sort direction: ${String(sortOrder)}`);
  }
  const first = { [sortBy]: direction } as Prisma.ProductOrderByWithRelationInput;
  return [first, ...TIE_BREAKERS.filter((t) => t.field !== sortBy).map((t) => t.order)];
}
