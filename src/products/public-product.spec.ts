import { stripInternalFields, toPublicProduct } from "./public-product";

describe("public product shape", () => {
  const row = {
    id: "p1",
    name: "Luna",
    createdById: "staff_1",
    updatedById: "staff_2",
    deletedAt: null,
    category: { id: "c1", name: "Sets", createdById: "staff_1", updatedById: null },
    variants: [{ id: "v1", sku: "S", stock: 3 }],
  };

  it("never exposes staff user ids or the soft-delete marker, on the product or its category", () => {
    const out = toPublicProduct(row) as unknown as Record<string, unknown>;
    expect(out).not.toHaveProperty("createdById");
    expect(out).not.toHaveProperty("updatedById");
    expect(out).not.toHaveProperty("deletedAt");
    expect(out.category).not.toHaveProperty("createdById");
    expect(out.category).not.toHaveProperty("updatedById");
  });

  it("keeps every field the storefront reads and does not mutate the source row", () => {
    const out = toPublicProduct(row);
    expect(out).toMatchObject({ id: "p1", name: "Luna", variants: [{ id: "v1", sku: "S", stock: 3 }] });
    expect(out.category).toMatchObject({ id: "c1", name: "Sets" });
    expect(row.createdById).toBe("staff_1");
    expect(stripInternalFields({ a: 1 })).toEqual({ a: 1 });
  });
});
