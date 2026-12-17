import { readFileSync } from "fs";
import { join } from "path";
import { ARABIC_FOLD_FROM, ARABIC_FOLD_TO, ARABIC_STRIP } from "../common/utils/arabic-search";

/** The stored "Product"."searchText" must fold exactly like foldArabic (T9 + P4). The SQL spells the character lists as U& escapes. */
const mig = (d: string) =>
  readFileSync(join(__dirname, "..", "..", "prisma", "migrations", d, "migration.sql"), "utf8");
const col = mig("20261218000000_product_search_text");
const decode = (esc: string) =>
  esc.replace(/\\([0-9A-F]{4})/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)));
const literals = [...col.matchAll(/U&'([^']*)'/g)].map((m) => decode(m[1]));

describe("product searchText migration matches the TypeScript fold", () => {
  it("PS-1 the strip class, the FROM list and the TO list are the ones foldArabic uses", () => {
    const [strip, from, to] = literals;
    expect(strip).toBe("[ً-ٰٟـ]");
    // every character foldArabic strips is inside the class
    const re = new RegExp(strip);
    for (const ch of ARABIC_STRIP) expect(re.test(ch)).toBe(true);
    expect([...strip].length).toBe(strip.length); // no astral characters
    expect(from).toBe(ARABIC_FOLD_FROM);
    expect(to).toBe(ARABIC_FOLD_TO);
  });
  it("PS-2 a STORED generated column over name/description/shortDescription, separated by chr(31), lower-cased first", () => {
    expect(col).toMatch(/ADD COLUMN "searchText" text GENERATED ALWAYS AS/);
    expect(col).toMatch(/\) STORED;/);
    expect(col).toContain(
      `coalesce("name", '') || chr(31) || coalesce("description", '') || chr(31) || coalesce("shortDescription", '')`,
    );
    expect(col).toMatch(/lower\(coalesce\("name"/);
  });
  it("PS-3 the index is one CONCURRENTLY statement in its own file, with a rollback that drops it and the column", () => {
    const idx = mig("20261218000100_product_search_text_index");
    expect(idx.split("\n").filter((l) => /^CREATE INDEX/.test(l))).toHaveLength(1);
    expect(idx).toMatch(
      /CREATE INDEX CONCURRENTLY IF NOT EXISTS "Product_searchText_trgm_idx" ON "Product" USING GIN \("searchText" gin_trgm_ops\);/,
    );
    const rb = (n: string) => readFileSync(join(__dirname, "..", "..", "prisma", "rollback", `${n}.down.sql`), "utf8");
    expect(rb("20261218000100_product_search_text_index")).toMatch(
      /DROP INDEX IF EXISTS "Product_searchText_trgm_idx"/,
    );
    expect(rb("20261218000000_product_search_text")).toMatch(/DROP COLUMN IF EXISTS "searchText"/);
  });
});
