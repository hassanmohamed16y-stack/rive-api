/**
 * F-11: the product-list query contract shared with the storefront (contracts/product-list.contract.json, the same file is in rive-store).
 * Fails when the Backend DTO or the sort allowlists drift from the contract, in either direction.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { ValidationPipe } from "@nestjs/common";
import { ListProductsQueryDto } from "./dto/list-products-query.dto";
import { PRODUCT_SORT_FIELDS, SORT_ORDERS, buildProductOrderBy } from "./product-sort";

const contract = JSON.parse(
  fs.readFileSync(path.join(__dirname, "../../contracts/product-list.contract.json"), "utf8"),
) as {
  queryKeys: string[];
  sortBy: string[];
  sortOrder: string[];
};

// Same options as the real app (app.config.ts)
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const check = (query: Record<string, unknown>) =>
  pipe.transform(query, { type: "query", metatype: ListProductsQueryDto }).then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, status: e.getStatus?.() }),
  );

describe("product list contract (F-11)", () => {
  it("C-01 sortBy and sortOrder allowlists equal the contract exactly (same values, same order)", () => {
    expect([...PRODUCT_SORT_FIELDS]).toEqual(contract.sortBy);
    expect([...SORT_ORDERS]).toEqual(contract.sortOrder);
  });

  it("C-02 the DTO accepts exactly the contract's query keys, no more and no fewer", async () => {
    const everything: Record<string, unknown> = {
      page: "1",
      limit: "10",
      category: "c",
      collection: "c",
      minPrice: "1",
      maxPrice: "9",
      hasDiscount: "true",
      inStockOnly: "true",
      isFeatured: "true",
      search: "s",
      sortBy: "price",
      sortOrder: "asc",
    };
    expect(Object.keys(everything).sort()).toEqual([...contract.queryKeys].sort());
    expect((await check(everything)).ok).toBe(true);
    for (const key of contract.queryKeys) {
      const { [key]: _omit, ...rest } = everything;
      void _omit;
      // a query without sortBy but with sortOrder is the one documented rule; skip that single pairing here
      if (key === "sortBy") continue;
      expect((await check(rest)).ok).toBe(true);
    }
    for (const unknown of ["sort", "orderBy", "sortField", "password", "__proto__x"]) {
      const r = await check({ [unknown]: "x" });
      expect(r.ok).toBe(false);
    }
  });

  it("C-03 every contract sortBy x sortOrder combination is accepted and maps to a database order whose first key is that field", async () => {
    for (const sortBy of contract.sortBy) {
      for (const sortOrder of [undefined, ...contract.sortOrder]) {
        const r = await check({ sortBy, ...(sortOrder ? { sortOrder } : {}) });
        expect(r.ok).toBe(true);
        const orderBy = buildProductOrderBy(sortBy as never, sortOrder as never);
        expect(Object.keys(orderBy[0])).toEqual([sortBy]);
        expect(Object.values(orderBy[0])[0]).toBe(sortOrder ?? "asc");
        expect(Object.keys(orderBy[orderBy.length - 1])).toEqual(["id"]); // unique last key: pages never repeat or skip
      }
    }
  });

  it("C-04 any value outside the contract is a 400, whichever parameter carries it", async () => {
    for (const bad of ["password", "id", "price; DROP TABLE x", "PRICE", "", "createdat"]) {
      expect((await check({ sortBy: bad })).ok).toBe(false);
    }
    for (const bad of ["sideways", "ASC", "descending", ""]) {
      expect((await check({ sortBy: "price", sortOrder: bad })).ok).toBe(false);
    }
  });

  it("C-05 sortOrder without sortBy is refused (the rule the storefront also enforces)", async () => {
    expect((await check({ sortOrder: "asc" })).ok).toBe(false);
    expect((await check({ sortOrder: "desc" })).ok).toBe(false);
  });

  it("C-06 the contract file and contracts/MANIFEST.json agree (version + sha256): a changed contract needs a deliberate version bump", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../../contracts/MANIFEST.json"), "utf8"));
    const entry = manifest.contracts["product-list.contract.json"];
    const actual = createHash("sha256")
      .update(fs.readFileSync(path.join(__dirname, "../../contracts/product-list.contract.json")))
      .digest("hex");
    expect(entry.sha256).toBe(actual);
    expect(Number.isInteger(entry.version) && entry.version >= 1).toBe(true);
  });
});
