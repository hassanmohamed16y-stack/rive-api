-- A7: "on sale" filter as ONE query. hasDiscount = compareAtPrice is set and higher than price (same rule as before: an equal or lower compare price is not a discount).
-- GENERATED STORED: PostgreSQL keeps it in step with price/compareAtPrice; the application never writes it (Prisma reads it as a database-generated column).
-- Adding a stored column rewrites the table once (ACCESS EXCLUSIVE lock, measured 8.8 s at 50,000 products on a small test machine): run it in a quiet minute.
-- Rollback: prisma/rollback/20261220000000_product_has_discount.down.sql
ALTER TABLE "Product" ADD COLUMN "hasDiscount" boolean GENERATED ALWAYS AS ("compareAtPrice" IS NOT NULL AND "compareAtPrice" > "price") STORED;
