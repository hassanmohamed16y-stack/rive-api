import { Prisma, ProductStatus } from "../generated/prisma/client";

/**
 * Statuses of a product that is live on the store. The public catalog lists and opens these, so checkout
 * (online and manual orders), collections and the dashboard counters must accept exactly the same set;
 * otherwise a product the shopper can see is refused at checkout as "unavailable".
 */
export const LIVE_PRODUCT_STATUSES: ProductStatus[] = [ProductStatus.ACTIVE, ProductStatus.PUBLISHED];

export const isLiveProductStatus = (status: ProductStatus): boolean => LIVE_PRODUCT_STATUSES.includes(status);

/**
 * RIV-REV-050 / RIV-REV-051: the ONE rule for "a shopper may see this product" - not soft-deleted AND live (ACTIVE / PUBLISHED).
 * Catalog, product page, collections, wishlist, bundles and reviews all use it, so a deleted or unpublished product can
 * never reappear through a side door. (The Prisma soft-delete middleware already hides deleted rows from top-level queries;
 * relation filters, nested reads and raw SQL do not get it, so they must carry this where-clause explicitly.)
 */
export const PUBLIC_PRODUCT_WHERE: Prisma.ProductWhereInput = {
  deletedAt: null,
  status: { in: LIVE_PRODUCT_STATUSES },
};
