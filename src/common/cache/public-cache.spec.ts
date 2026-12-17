import { CallHandler, ExecutionContext } from "@nestjs/common";
import { lastValueFrom, of } from "rxjs";
import * as fs from "fs";
import * as path from "path";
import { PUBLIC_CACHE_KEY, PublicCache, PublicCacheInterceptor } from "./public-cache";

class Demo {
  @PublicCache(30, 60)
  list() {
    return [];
  }
  plain() {
    return [];
  }
}

function run(handlerName: "list" | "plain", headers: Record<string, string> = {}) {
  const set: Record<string, string> = {};
  const ctx = {
    getHandler: () => Demo.prototype[handlerName],
    switchToHttp: () => ({
      getRequest: () => ({ headers }),
      getResponse: () => ({ setHeader: (k: string, v: string) => (set[k] = v) }),
    }),
  } as unknown as ExecutionContext;
  const next: CallHandler = { handle: () => of("ok") };
  return lastValueFrom(new PublicCacheInterceptor().intercept(ctx, next)).then(() => set);
}

describe("PublicCacheInterceptor", () => {
  it("anonymous success: public, revalidated by browsers, kept by a shared cache for s-maxage", async () => {
    expect((await run("list"))["Cache-Control"]).toBe("public, max-age=0, s-maxage=30, stale-while-revalidate=60");
  });

  it("a request with an Authorization header or a cookie gets private, no-store", async () => {
    expect((await run("list", { authorization: "Bearer x" }))["Cache-Control"]).toBe("private, no-store");
    expect((await run("list", { cookie: "a=b" }))["Cache-Control"]).toBe("private, no-store");
  });

  it("a route without the decorator gets no Cache-Control from it", async () => {
    expect(await run("plain")).toEqual({});
  });

  it("an error never gets the header (the handler throws, nothing is set)", async () => {
    const set: Record<string, string> = {};
    const ctx = {
      getHandler: () => Demo.prototype.list,
      switchToHttp: () => ({
        getRequest: () => ({ headers: {} }),
        getResponse: () => ({ setHeader: (k: string, v: string) => (set[k] = v) }),
      }),
    } as unknown as ExecutionContext;
    const failing: CallHandler = {
      handle: () => {
        throw new Error("boom");
      },
    };
    expect(() => new PublicCacheInterceptor().intercept(ctx, failing)).toThrow("boom");
    expect(set).toEqual({});
  });
});

/** The safety net: a public cache can only ever sit on guard-free GET routes. */
describe("public cache is only on public GET routes (scans every controller)", () => {
  const files: string[] = [];
  (function walk(dir: string) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".controller.ts")) files.push(p);
    }
  })(path.join(__dirname, "../.."));

  it("every route that has @PublicCache is a GET, has no guard on the method or class, and is not an admin/auth route", () => {
    let found = 0;
    for (const file of files) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const mod = require(file) as Record<string, unknown>;
      for (const exported of Object.values(mod)) {
        if (typeof exported !== "function") continue;
        const proto = (exported as { prototype: Record<string, unknown> }).prototype;
        for (const name of Object.getOwnPropertyNames(proto)) {
          const handler = proto[name];
          if (typeof handler !== "function" || !Reflect.getMetadata(PUBLIC_CACHE_KEY, handler)) continue;
          found += 1;
          const where = `${path.basename(file)}#${name}`;
          expect({ where, method: Reflect.getMetadata("method", handler) }).toEqual({ where, method: 0 }); // RequestMethod.GET === 0
          expect({ where, guards: Reflect.getMetadata("__guards__", handler) ?? [] }).toEqual({ where, guards: [] });
          expect({ where, guards: Reflect.getMetadata("__guards__", exported as object) ?? [] }).toEqual({
            where,
            guards: [],
          });
          expect({ where, path: String(Reflect.getMetadata("path", handler)) }).not.toEqual({
            where,
            path: expect.stringMatching(/admin/i),
          });
        }
      }
    }
    expect(found).toBe(12); // products x3 (list, redirect, one), categories, collections x2, site/public, banners, shipping-zones, static page, bundles x2
  });
});
