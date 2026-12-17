import { DEFAULT_ROLES, OWNER_ONLY_PERMISSIONS } from "../../prisma/staff-policy";
import { PERMISSION_CATALOG } from "../auth/permission-catalog";

const KEYS = PERMISSION_CATALOG.map((p) => p.key);

describe("B8 staff policy as code", () => {
  it("SP-1: exactly full_admin, sales and support exist, and only full_admin takes the whole catalog", () => {
    expect(DEFAULT_ROLES.map((r) => r.name)).toEqual(["full_admin", "sales", "support"]);
    expect(DEFAULT_ROLES.filter((r) => r.permissionKeys === null).map((r) => r.name)).toEqual(["full_admin"]);
  });

  it("SP-2: every permission a role names exists in the catalog, with no duplicates", () => {
    for (const r of DEFAULT_ROLES) {
      if (!r.permissionKeys) continue;
      expect(r.permissionKeys.filter((k) => !KEYS.includes(k))).toEqual([]);
      expect(new Set(r.permissionKeys).size).toBe(r.permissionKeys.length);
    }
  });

  it("SP-3: staff roles hold none of the owner-only permissions (money out, bulk data, deletes, staff, settings)", () => {
    for (const r of DEFAULT_ROLES.filter((x) => x.permissionKeys)) {
      expect(r.permissionKeys!.filter((k) => OWNER_ONLY_PERMISSIONS.test(k))).toEqual([]);
    }
  });

  it("SP-4: the owner-only rule really covers the dangerous catalog entries (guards the rule itself)", () => {
    for (const k of [
      "orders.refund",
      "refunds.resolve",
      "customers.export",
      "customers.delete",
      "products.import",
      "users.create",
      "settings.edit",
      "audit.view",
      "orders.edit_shipping_address",
      "orders.confirm_payment",
      "returns.approve",
    ]) {
      expect(OWNER_ONLY_PERMISSIONS.test(k)).toBe(true);
    }
    for (const k of ["orders.view", "orders.update_status", "customers.view", "products.view", "stats.view"]) {
      expect(OWNER_ONLY_PERMISSIONS.test(k)).toBe(false);
    }
  });

  it("SP-5: support cannot touch products or prices; sales cannot edit customers", () => {
    const support = DEFAULT_ROLES.find((r) => r.name === "support")!.permissionKeys!;
    const sales = DEFAULT_ROLES.find((r) => r.name === "sales")!.permissionKeys!;
    expect(support.filter((k) => /^(products|coupons|bundles|banners)\./.test(k))).toEqual([]);
    expect(sales).not.toContain("customers.edit");
  });
});
