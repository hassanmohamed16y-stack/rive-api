import "reflect-metadata";
import * as fs from "fs";
import * as path from "path";
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { ROLES_KEY } from "../auth/roles.decorator";
import { PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { THROTTLER_LIMIT, THROTTLER_SKIP } from "@nestjs/throttler/dist/throttler.constants";

/** Test helper: lists every HTTP route of the app from its decorators (no server needed). */
export type Route = {
  controller: string;
  method: string;
  path: string;
  guards: string[];
  roles: string[];
  permissions: string[];
  /** @SkipThrottle on the class or the handler (the global throttle guard then ignores the route) */
  skipThrottle: boolean;
  /** an explicit @Throttle limit on the class or the handler, when there is one */
  throttleLimit: number | null;
};

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controllerFiles(full, out);
    else if (entry.name.endsWith(".controller.ts")) out.push(full);
  }
  return out;
}

const join = (a: string, b: string) =>
  `/${[a, b].filter(Boolean).join("/")}`.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [""] : [String(v)]);
const guardNames = (v: unknown): string[] => (Array.isArray(v) ? v.map((g: any) => g?.name ?? String(g)) : []);

export function collectRoutes(): Route[] {
  const routes: Route[] = [];
  for (const file of controllerFiles(path.join(__dirname, ".."))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file);
    for (const exported of Object.values(mod)) {
      if (typeof exported !== "function") continue;
      const basePaths = Reflect.getMetadata(PATH_METADATA, exported);
      if (basePaths === undefined) continue;
      const classGuards = guardNames(Reflect.getMetadata(GUARDS_METADATA, exported));
      const classRoles = Reflect.getMetadata(ROLES_KEY, exported) ?? [];
      for (const key of Object.getOwnPropertyNames(exported.prototype)) {
        if (key === "constructor") continue;
        const handler = exported.prototype[key];
        if (typeof handler !== "function") continue;
        const subPaths = Reflect.getMetadata(PATH_METADATA, handler);
        const verb = Reflect.getMetadata(METHOD_METADATA, handler);
        if (subPaths === undefined || verb === undefined) continue;
        const guards = [...classGuards, ...guardNames(Reflect.getMetadata(GUARDS_METADATA, handler))];
        const roles = [...classRoles, ...(Reflect.getMetadata(ROLES_KEY, handler) ?? [])];
        const permissions = Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? [];
        const skipThrottle =
          Reflect.getMetadata(`${THROTTLER_SKIP}default`, exported) === true ||
          Reflect.getMetadata(`${THROTTLER_SKIP}default`, handler) === true;
        const limit =
          Reflect.getMetadata(`${THROTTLER_LIMIT}default`, handler) ??
          Reflect.getMetadata(`${THROTTLER_LIMIT}default`, exported);
        const throttleLimit = typeof limit === "number" ? limit : null;
        for (const base of asList(basePaths)) {
          for (const sub of asList(subPaths)) {
            routes.push({
              controller: exported.name,
              method: RequestMethod[verb] ?? String(verb),
              path: join(base, sub),
              guards,
              roles,
              permissions,
              skipThrottle,
              throttleLimit,
            });
          }
        }
      }
    }
  }
  return routes;
}
