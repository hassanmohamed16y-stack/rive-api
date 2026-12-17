import { buildOrderSearchWhere } from "./order-search";

describe("buildOrderSearchWhere (shared by the list and the export)", () => {
  it("returns null for empty / blank input", () => {
    expect(buildOrderSearchWhere(undefined)).toBeNull();
    expect(buildOrderSearchWhere("   ")).toBeNull();
  });
  it("matches order number, name and e-mail case-insensitively", () => {
    const w = buildOrderSearchWhere(" Sara ")!;
    expect(w).toContainEqual({ orderNumber: { contains: "Sara", mode: "insensitive" } });
    expect(w).toContainEqual({ customerName: { contains: "Sara", mode: "insensitive" } });
    expect(w).toContainEqual({ customerEmail: { contains: "Sara", mode: "insensitive" } });
  });
  it("matches a phone by its last 10 digits whatever the formatting", () => {
    expect(buildOrderSearchWhere("+20 100 123 4567")).toContainEqual({ shippingPhone: { contains: "1001234567" } });
    expect(buildOrderSearchWhere("12345")!.some((c) => "shippingPhone" in c)).toBe(false); // too few digits to be a phone
  });
});
