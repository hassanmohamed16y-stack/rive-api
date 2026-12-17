/**
 * P3 batch 3.3, P2-E-002: the public cart-sync route used to store any JSON (up to ~1 MB a call) and nothing ever
 * deleted old carts. Now every cart line has a schema with small bounds, and a daily internal job purges old carts.
 */
import { ForbiddenException, UnauthorizedException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { readFileSync } from "fs";
import { join } from "path";
import { CartSessionsService } from "./cart-sessions.service";
import { InternalCartSessionsController } from "./internal-cart-sessions.controller";
import { SyncCartDto } from "./dto/sync-cart.dto";

const check = async (body: unknown) =>
  validate(plainToInstance(SyncCartDto, body), {
    whitelist: true,
    forbidNonWhitelisted: true,
    forbidUnknownValues: true,
  });
const line = (over: Record<string, unknown> = {}) => ({ variantId: "var_1", quantity: 2, price: 150, ...over });

describe("P2-E-002: the cart payload has a shape and small bounds", () => {
  it("accepts a normal cart", async () => {
    expect(
      await check({ sessionId: "abc", items: [line(), line({ variantId: "var_2", name: "Silk Gown", size: "M" })] }),
    ).toEqual([]);
    expect(await check({ items: [] })).toEqual([]);
  });

  it.each([
    ["an unknown field on a line", [line({ evil: "x" })]],
    ["a nested object where a value belongs", [line({ name: { a: { b: "c" } } })]],
    ["a quantity above 50", [line({ quantity: 51 })]],
    ["a zero or negative quantity", [line({ quantity: 0 })]],
    ["a fractional quantity", [line({ quantity: 1.5 })]],
    ["a negative price", [line({ price: -1 })]],
    ["a huge price", [line({ price: 1e12 })]],
    ["a very long name", [line({ name: "x".repeat(5000) })]],
    ["a missing variant id", [{ quantity: 1, price: 1 }]],
    ["a line that is not an object", ["just a string"]],
    ["more than 50 lines", Array.from({ length: 51 }, () => line())],
  ])("refuses %s", async (_label, items) => {
    expect((await check({ items })).length).toBeGreaterThan(0);
  });

  it("the largest cart that passes is a few tens of KB, not a megabyte", async () => {
    const max = Array.from({ length: 50 }, () =>
      line({
        variantId: "v".repeat(64),
        productId: "p".repeat(64),
        name: "n".repeat(120),
        productName: "n".repeat(120),
        size: "s".repeat(20),
        image: "i".repeat(300),
      }),
    );
    expect(await check({ items: max })).toEqual([]);
    expect(JSON.stringify(max).length).toBeLessThan(80_000);
  });
});

describe("P2-E-002: old carts are purged", () => {
  it("deletes carts not touched for 30 days", async () => {
    const prisma: any = { cartSession: { deleteMany: jest.fn().mockResolvedValue({ count: 7 }) } };
    const service = new CartSessionsService(prisma);
    const now = new Date("2026-12-11T10:00:00Z");
    await expect(service.purgeStaleCarts(now)).resolves.toEqual({ deleted: 7 });
    expect(prisma.cartSession.deleteMany).toHaveBeenCalledWith({
      where: { lastActivityAt: { lt: new Date("2026-11-11T10:00:00Z") } },
    });
  });

  describe("internal route", () => {
    const ORIGINAL = { ...process.env };
    const svc = { purgeStaleCarts: jest.fn().mockResolvedValue({ deleted: 1 }) };
    afterEach(() => {
      process.env = { ...ORIGINAL };
      jest.clearAllMocks();
    });
    it("needs the internal cron secret", async () => {
      const c = new InternalCartSessionsController(svc as any);
      delete process.env.INTERNAL_CRON_SECRET;
      await expect(c.purge("x")).rejects.toBeInstanceOf(ForbiddenException);
      process.env.INTERNAL_CRON_SECRET = "a-secure-internal-cron-secret-32-chars-min";
      await expect(c.purge(undefined)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(c.purge("wrong")).rejects.toBeInstanceOf(UnauthorizedException);
      expect(svc.purgeStaleCarts).not.toHaveBeenCalled();
      await expect(c.purge("a-secure-internal-cron-secret-32-chars-min")).resolves.toEqual({ deleted: 1 });
    });
  });

  it.each(["docker-compose.yml", "docker-compose.lite.yml"])("%s runs the purge once a day", (file) => {
    const text = readFileSync(join(__dirname, "..", "..", "deploy", file), "utf8");
    const l = text.split("\n").find((x) => x.includes("cron-job.sh purge-cart-sessions"));
    expect(l).toBeDefined();
    expect(l!.trim()).toMatch(/^27 3 \* \* \* /);
    expect(l).toContain("/api/v1/internal/cart-sessions/purge");
  });
});
