import "reflect-metadata";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { PermissionsGuard } from "../auth/permissions.guard";
import { FullAdminGuard } from "../auth/full-admin.guard";
import { ANY_ADMIN_KEY, PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { ROLES_KEY } from "../auth/roles.decorator";
import * as fs from "fs";
import * as path from "path";

/**
 * RIV-REV-009. PermissionsGuard is FAIL-CLOSED, and this spec makes sure no admin route can be added without a decision.
 *
 * It walks EVERY controller (not only those that already use PermissionsGuard) and classifies each route that an ADMIN
 * can reach (@Roles("ADMIN") on the handler or the class). A route is accepted only if it is one of:
 *   1. behind PermissionsGuard AND declares @RequirePermission(...)
 *   2. behind FullAdminGuard (role management)
 *   3. marked @AnyAdmin(reason): the documented "own data only" exceptions (the reason is stored in the metadata)
 * Anything else is "unclassified" and the test fails, listing it. The allow-list of exceptions is the decorator itself.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith(".controller.ts")) out.push(p);
  }
  return out;
}

type Row = { id: string; kind: "permission" | "full_admin" | "any_admin" | "unclassified"; reason?: string };

function classifyAll(): Row[] {
  const rows: Row[] = [];
  for (const file of walk(path.join(__dirname, ".."))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file) as Record<string, unknown>;
    for (const ctor of Object.values(mod)) {
      if (typeof ctor !== "function" || Reflect.getMetadata(PATH_METADATA, ctor) === undefined) continue;
      const classGuards: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ctor) ?? [];
      for (const key of Object.getOwnPropertyNames(ctor.prototype)) {
        const handler = ctor.prototype[key];
        if (typeof handler !== "function" || Reflect.getMetadata(METHOD_METADATA, handler) === undefined) continue;
        const roles: string[] = Reflect.getMetadata(ROLES_KEY, handler) ?? Reflect.getMetadata(ROLES_KEY, ctor) ?? [];
        if (!roles.includes("ADMIN")) continue; // public / customer / service-token routes are out of scope here
        const guards = [...classGuards, ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? [])];
        const perm: string[] | undefined =
          Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? Reflect.getMetadata(PERMISSIONS_KEY, ctor);
        const any: string | undefined =
          Reflect.getMetadata(ANY_ADMIN_KEY, handler) ?? Reflect.getMetadata(ANY_ADMIN_KEY, ctor);
        const id = `${ctor.name}.${key}`;
        if (guards.includes(PermissionsGuard) && perm && perm.length > 0) rows.push({ id, kind: "permission" });
        else if (guards.includes(FullAdminGuard)) rows.push({ id, kind: "full_admin" });
        else if (any) rows.push({ id, kind: "any_admin", reason: any });
        else rows.push({ id, kind: "unclassified" });
      }
    }
  }
  return rows;
}

describe("admin permission coverage (fail-closed PermissionsGuard, RIV-REV-009)", () => {
  const rows = classifyAll();

  it("finds the admin routes (the walk is not silently empty)", () => {
    expect(rows.length).toBeGreaterThan(150);
    expect(rows.filter((r) => r.kind === "permission").length).toBeGreaterThan(100);
  });

  it("every route an ADMIN can reach is classified: permission, full_admin, or an explicit @AnyAdmin(reason)", () => {
    expect(rows.filter((r) => r.kind === "unclassified").map((r) => r.id)).toEqual([]);
  });

  it("the @AnyAdmin exceptions are exactly the reviewed set: AdminPushController (9 own-data handlers) and the 2FA self-service routes", () => {
    const any = rows
      .filter((r) => r.kind === "any_admin")
      .map((r) => r.id)
      .sort();
    expect(any.filter((i) => i.startsWith("AdminPushController."))).toEqual(
      ["config", "inbox", "kinds", "list", "markOneRead", "markRead", "remove", "subscribe", "test", "update"]
        .map((n) => `AdminPushController.${n}`)
        .sort(),
    );
    expect(any.filter((i) => !i.startsWith("AdminPushController."))).toEqual(
      ["disableTwoFactor", "enableTwoFactor", "getTwoFactorStatus", "regenerateRecoveryCodes", "setupTwoFactor"].map(
        (n) => `AuthController.${n}`,
      ),
    );
    for (const r of rows.filter((x) => x.kind === "any_admin"))
      expect((r.reason ?? "").length).toBeGreaterThanOrEqual(10);
  });
});
