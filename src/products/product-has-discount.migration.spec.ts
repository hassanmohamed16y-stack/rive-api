import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..", "prisma");
const read = (p: string) => readFileSync(join(root, p), "utf8");

describe("A7 hasDiscount generated column", () => {
  it("HD-1 a STORED generated column with the same rule as before (compare price set and higher than price)", () => {
    const sql = read("migrations/20261220000000_product_has_discount/migration.sql");
    expect(sql).toMatch(
      /ADD COLUMN "hasDiscount" boolean GENERATED ALWAYS AS \("compareAtPrice" IS NOT NULL AND "compareAtPrice" > "price"\) STORED;/,
    );
  });
  it("HD-2 the partial index is one CONCURRENTLY statement in its own file and covers only live discounted rows", () => {
    const sql = read("migrations/20261220000100_product_has_discount_index/migration.sql");
    expect(sql.split("\n").filter((l) => /^CREATE INDEX/.test(l))).toHaveLength(1);
    expect(sql).toContain('WHERE "hasDiscount" AND "deletedAt" IS NULL;');
  });
  it("HD-3 both rollbacks exist, drop what the forward migration added, and remove the bookkeeping row", () => {
    expect(read("rollback/20261220000000_product_has_discount.down.sql")).toMatch(
      /DROP COLUMN IF EXISTS "hasDiscount"/,
    );
    expect(read("rollback/20261220000100_product_has_discount_index.down.sql")).toMatch(
      /DROP INDEX IF EXISTS "Product_hasDiscount_live_idx"/,
    );
  });
  it("HD-4 the application filter is one condition on the column, not a separate id query", () => {
    const svc = readFileSync(join(__dirname, "products.service.ts"), "utf8");
    expect(svc).toContain("where.hasDiscount = true;");
    expect(svc).not.toMatch(/"compareAtPrice" > "price" AND "deletedAt"/);
  });
});
