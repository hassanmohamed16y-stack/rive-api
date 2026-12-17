-- Arabic-aware product search (T9 follow-up, P4): the folded text of a product is STORED once instead of being recomputed for every row on every search.
-- Measured on 6,000 products (throw-away PostgreSQL 16): one search scanned and folded the whole catalogue, ~150-260 ms each and ~15-27 searches/s in total on 4 cores.
-- searchText = fold(name, description, shortDescription) with the same rules as src/common/utils/arabic-search.ts (diacritics and tatweel removed, alef/yaa/taa-marbuta
-- variants and Arabic digits unified, lower case); the three fields are joined with chr(31) so a term can never match across two fields.
-- GENERATED STORED: PostgreSQL keeps it in step with the three columns; the application never writes it (Prisma does not model it, like the CHECK constraints).
-- Adding a stored column rewrites the table once (ACCESS EXCLUSIVE lock, seconds at ~50k products): run it in a quiet minute. Rollback: prisma/rollback/20261218000000_product_search_text.down.sql
ALTER TABLE "Product" ADD COLUMN "searchText" text GENERATED ALWAYS AS (
  translate(
    regexp_replace(lower(coalesce("name", '') || chr(31) || coalesce("description", '') || chr(31) || coalesce("shortDescription", '')), U&'[\064B-\065F\0670\0640]', '', 'g'),
    U&'\0623\0625\0622\0671\0649\0629\0624\0626\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9',
    U&'\0627\0627\0627\0627\064A\0647\0648\064A01234567890123456789'
  )
) STORED;
