/** Every foreign key in the Prisma schema has an index (or unique key / primary key) that starts with its first column, and the migrations create them. */
import * as fs from "fs";
import * as path from "path";

const root = path.join(__dirname, "../..");
const schema = fs.readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");

function modelsWithoutLeadingIndex(): string[] {
  const missing: string[] = [];
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const [, name, body] = m;
    const lines = body.split("\n").map((l) => l.trim());
    const leading = new Set<string>();
    const fks = new Set<string>();
    for (const l of lines) {
      const rel = l.match(/@relation\([^)]*fields:\s*\[([^\]]+)\]/);
      if (rel) fks.add(rel[1].split(",")[0].trim());
      const blockIdx = l.match(/^@@(?:index|unique|id)\(\[([^\]]+)\]/);
      if (blockIdx) leading.add(blockIdx[1].split(",")[0].trim().split("(")[0]);
      const field = l.match(/^(\w+)\s+\S+.*(@unique|@id)\b/);
      if (field) leading.add(field[1]);
    }
    for (const fk of fks) if (!leading.has(fk)) missing.push(`${name}.${fk}`);
  }
  return missing;
}

describe("foreign key indexes", () => {
  it("FK-01 every foreign key column has a leading index in the schema", () => {
    expect(modelsWithoutLeadingIndex()).toEqual([]);
  });

  it("FK-02 the migrations create the indexes that were added, with a rollback each", () => {
    const wanted = [
      "GuestSessionEntry_orderId_idx",
      "Review_customerId_idx",
      "WishlistItem_productId_idx",
      "Refund_requestedById_idx",
      "PendingApproval_resolvedByUserId_idx",
      "Category_createdById_idx",
      "Category_updatedById_idx",
      "Product_createdById_idx",
      "Product_updatedById_idx",
      "Order_updatedById_idx",
    ];
    const sql = (dir: string, file: string) => fs.readFileSync(path.join(root, "prisma", dir, file), "utf8");
    const up =
      sql("migrations/20261224000000_foreign_key_indexes", "migration.sql") +
      sql("migrations/20261224000100_order_updated_by_index", "migration.sql");
    const down =
      sql("rollback", "20261224000000_foreign_key_indexes.down.sql") +
      sql("rollback", "20261224000100_order_updated_by_index.down.sql");
    for (const idx of wanted) {
      expect(up).toContain(`"${idx}"`);
      expect(down).toContain(`DROP INDEX IF EXISTS "${idx}"`);
    }
  });

  it("FK-03 the large Order table's index is a single CONCURRENTLY statement", () => {
    const f = fs.readFileSync(
      path.join(root, "prisma/migrations/20261224000100_order_updated_by_index/migration.sql"),
      "utf8",
    );
    const statements = f
      .split("\n")
      .filter((l) => !l.startsWith("--") && l.trim())
      .join(" ")
      .split(";")
      .filter((x) => x.trim());
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain("CREATE INDEX CONCURRENTLY");
  });
});
