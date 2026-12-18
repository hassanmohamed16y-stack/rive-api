import "reflect-metadata";
import { hashGuestToken } from "../common/utils/order-ownership";
import { ConflictException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { CouponType, OrderStatus, ProductStatus } from "../generated/prisma/client";
import { CreateOrderDto } from "./dto/create-order.dto";
import { OrdersService } from "./orders.service";
import { IDEMPOTENCY_KEY_CONFLICT } from "./idempotency-payload";

const KEY = "0f6c1c1e-9b7a-4a51-8a0e-2f1d3c4b5a69";
const baseDto = {
  customerName: "Aisha Rahman",
  shippingCity: "Cairo",
  shippingAddress: "5 Nile St",
  shippingPhone: "01012345678",
  paymentMethod: "COD",
  items: [{ productVariantId: "variant-1", quantity: 1 }],
} as const;

function build(existing: Record<string, unknown> | null, coupon?: Record<string, unknown>) {
  const variant = {
    id: "variant-1",
    stock: 10,
    isAvailable: true,
    price: "100.00",
    product: { status: ProductStatus.ACTIVE },
  };
  const tx: any = {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: "u", role: "CUSTOMER", isActive: true, isBlocked: false, deletedAt: null }),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    siteSettings: { findUnique: jest.fn().mockResolvedValue({ id: "default", codEnabled: true }) },
    productVariant: {
      findMany: jest.fn().mockResolvedValue([variant]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    coupon: {
      findUnique: jest.fn().mockResolvedValue(coupon ?? null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    shippingZone: {
      findMany: jest.fn().mockResolvedValue([{ id: "z", cityLabel: "Cairo", price: "50.00", isActive: true }]),
    },
    order: {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(async ({ data }: any) => ({ id: "new", ...data, items: [] })),
    },
  };
  const prisma: any = {
    $transaction: (fn: (t: unknown) => unknown) => fn(tx),
    order: { findUnique: jest.fn().mockResolvedValue(existing), update: jest.fn().mockResolvedValue({}) },
  };
  const service = new OrdersService(prisma, { record: jest.fn(), recordStrict: jest.fn() } as any);
  return { service, prisma, tx };
}

const existingOrder = (over: Record<string, unknown> = {}) => ({
  id: "o-1",
  orderNumber: "RIV-1",
  idempotencyKey: KEY,
  userId: null,
  shippingPhone: "+201012345678",
  guestAccessTokenHash: hashGuestToken("secret-guest-token"),
  status: OrderStatus.PENDING,
  // what the first request stored (it must match baseDto for a true retry)
  customerName: "Aisha Rahman",
  customerEmail: null,
  shippingAddress: "5 Nile St",
  shippingCity: "Cairo",
  shippingCountry: "Egypt",
  shippingZipCode: null,
  notes: null,
  marketingOptIn: false,
  paymentMethod: "COD",
  couponCode: null,
  items: [{ productVariantId: "variant-1", quantity: 1 }],
  ...over,
});

describe("OrdersService.create idempotency replay", () => {
  it("returns the original order to the same guest with the same phone (true retry)", async () => {
    const { service, tx, prisma } = build(existingOrder());
    const result = await service.create({ ...baseDto, idempotencyKey: KEY } as any);
    expect(result).toMatchObject({ id: "o-1" });
    // only a hash is stored, so a replay hands out a fresh token (once) and replaces the stored hash with its hash
    const fresh = (result as { guestAccessToken?: string }).guestAccessToken;
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe("secret-guest-token");
    expect(prisma.order.update).toHaveBeenCalledWith({
      where: { id: "o-1" },
      data: { guestAccessTokenHash: hashGuestToken(fresh as string) },
    });
    expect(tx.productVariant.findMany).not.toHaveBeenCalled();
  });

  it("accepts the phone in any format the checkout allows (+20 / 0 prefix)", async () => {
    const { service } = build(existingOrder());
    await expect(
      service.create({ ...baseDto, shippingPhone: "+20 101 234 5678", idempotencyKey: KEY } as any),
    ).resolves.toMatchObject({ id: "o-1" });
  });

  it("refuses to hand a guest order (and its token) to someone with a different phone", async () => {
    const { service } = build(existingOrder());
    await expect(
      service.create({ ...baseDto, shippingPhone: "01099999999", idempotencyKey: KEY } as any),
    ).rejects.toThrow(ConflictException);
  });

  it("refuses a logged-in user replaying a guest's key, even with the same phone", async () => {
    const { service } = build(existingOrder());
    await expect(service.create({ ...baseDto, idempotencyKey: KEY } as any, "user-2")).rejects.toThrow(
      ConflictException,
    );
  });

  it("refuses a different user replaying another user's key", async () => {
    const { service } = build(existingOrder({ userId: "user-1", guestAccessTokenHash: null }));
    await expect(service.create({ ...baseDto, idempotencyKey: KEY } as any, "user-2")).rejects.toThrow(
      ConflictException,
    );
  });

  it("refuses a guest replaying a logged-in user's key", async () => {
    const { service } = build(existingOrder({ userId: "user-1", guestAccessTokenHash: null }));
    await expect(service.create({ ...baseDto, idempotencyKey: KEY } as any)).rejects.toThrow(ConflictException);
  });

  it("returns the order to its own logged-in owner", async () => {
    const { service } = build(existingOrder({ userId: "user-1", guestAccessTokenHash: null }));
    await expect(service.create({ ...baseDto, idempotencyKey: KEY } as any, "user-1")).resolves.toMatchObject({
      id: "o-1",
    });
  });

  it("applies the same rule when two requests race and the unique index fires (P2002)", async () => {
    const { service, prisma, tx } = build(null);
    tx.order.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    prisma.order.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(existingOrder({ shippingPhone: "+201099999999" }));
    await expect(service.create({ ...baseDto, idempotencyKey: KEY } as any)).rejects.toThrow(ConflictException);
  });
});

describe("B2: idempotency key and the payload of the order", () => {
  const retry = (dtoOver: Record<string, unknown>, stored: Record<string, unknown> = {}) => {
    const { service, tx } = build(existingOrder(stored));
    return { tx, run: () => service.create({ ...baseDto, idempotencyKey: KEY, ...dtoOver } as any) };
  };

  it("same key and the same order: replays the original, creates nothing", async () => {
    const { run, tx } = retry({});
    await expect(run()).resolves.toMatchObject({ id: "o-1" });
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it("the order of the lines, spaces and letter case where meaningless do not make it a different order", async () => {
    const stored = {
      customerEmail: "Aisha@Example.com",
      couponCode: "SUMMER20",
      items: [
        { productVariantId: "variant-1", quantity: 1 },
        { productVariantId: "variant-2", quantity: 3 },
      ],
    };
    const { run } = retry(
      {
        customerName: "  Aisha Rahman ",
        shippingAddress: "5 Nile St  ",
        customerEmail: " aisha@example.com",
        couponCode: " summer20 ",
        items: [
          { productVariantId: "variant-2", quantity: 3 },
          { productVariantId: "variant-1", quantity: 1 },
        ],
      },
      stored,
    );
    await expect(run()).resolves.toMatchObject({ id: "o-1" });
  });

  it.each<[string, Record<string, unknown>]>([
    ["a different product", { items: [{ productVariantId: "variant-9", quantity: 1 }] }],
    ["a different quantity", { items: [{ productVariantId: "variant-1", quantity: 2 }] }],
    [
      "an extra line",
      {
        items: [
          { productVariantId: "variant-1", quantity: 1 },
          { productVariantId: "variant-2", quantity: 1 },
        ],
      },
    ],
    ["a removed line", { items: [] }],
    ["a different delivery address", { shippingAddress: "9 Other Street" }],
    ["a different city", { shippingCity: "Giza" }],
    ["a different name", { customerName: "Someone Else" }],
    ["a different e-mail", { customerEmail: "other@example.com" }],
    ["a different note", { notes: "ring twice" }],
    ["a coupon that the first order did not use", { couponCode: "SUMMER20" }],
    ["another payment method", { paymentMethod: "INSTAPAY" }],
    ["a different marketing choice", { marketingOptIn: true }],
    ["a different zip code", { shippingZipCode: "11511" }],
  ])("%s: 409 IDEMPOTENCY_KEY_CONFLICT, the old order is not returned", async (_name, over) => {
    const { run, tx } = retry(over);
    const error = await run().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({ code: IDEMPOTENCY_KEY_CONFLICT });
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it("a coupon dropped from the retry is also a different order", async () => {
    const { run } = retry({}, { couponCode: "SUMMER20" });
    await expect(run()).rejects.toThrow(ConflictException);
  });

  it("the conflict answer leaks nothing: no order number, no token, no phone, and it does not say what differed", async () => {
    const { run } = retry({ shippingAddress: "9 Other Street" });
    const error = (await run().catch((e: unknown) => e)) as ConflictException;
    const body = JSON.stringify(error.getResponse());
    for (const secret of [
      "RIV-1",
      "secret-guest-token",
      "01012345678",
      "+201012345678",
      "5 Nile St",
      "Aisha",
      "variant-1",
    ]) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toMatch(/address|basket|quantity|differ(ed|ent) (field|item)/i);
  });

  it("a wrong buyer and a changed basket get the same answer (the key reveals nothing)", async () => {
    const wrongPhone = await retry({ shippingPhone: "01099999999" })
      .run()
      .catch((e: unknown) => e as ConflictException);
    const changedBasket = await retry({ items: [{ productVariantId: "variant-9", quantity: 1 }] })
      .run()
      .catch((e: unknown) => e as ConflictException);
    expect((wrongPhone as ConflictException).getResponse()).toEqual((changedBasket as ConflictException).getResponse());
  });

  it("two identical requests at the same time: one creates, the other replays it (no second order)", async () => {
    const { service, prisma, tx } = build(null);
    const created = existingOrder({ id: "winner" });
    // The unique index decides: the second insert fails with P2002 and then reads the winner.
    tx.order.create
      .mockImplementationOnce(async ({ data }: any) => ({ id: "winner", ...data, items: data.items?.create ?? [] }))
      .mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    prisma.order.findUnique
      .mockResolvedValueOnce(null) // first request: nothing yet
      .mockResolvedValueOnce(null) // second request: nothing yet when it starts
      .mockResolvedValueOnce(created); // after the race: the winner
    const dto = { ...baseDto, idempotencyKey: KEY } as any;
    const results = await Promise.all([service.create(dto), service.create(dto)]);
    expect(tx.order.create).toHaveBeenCalledTimes(2); // both tried; only one insert succeeded
    expect(results.map((r: any) => r.id).sort()).toEqual(["winner", "winner"]);
  });

  it("two concurrent requests with the same key but different baskets: the loser gets 409, not the winner's order", async () => {
    const { service, prisma, tx } = build(null);
    tx.order.create.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: "P2002" }));
    prisma.order.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(existingOrder());
    await expect(
      service.create({
        ...baseDto,
        idempotencyKey: KEY,
        items: [{ productVariantId: "variant-1", quantity: 5 }],
      } as any),
    ).rejects.toThrow(ConflictException);
  });
});

describe("CreateOrderDto idempotencyKey", () => {
  const check = (idempotencyKey: string) =>
    validate(plainToInstance(CreateOrderDto, { ...baseDto, idempotencyKey })).then((e) =>
      e.filter((x) => x.property === "idempotencyKey"),
    );

  it("accepts a UUID (what the store sends) and a 16-char key", async () => {
    expect(await check(KEY)).toHaveLength(0);
    expect(await check("idemp_1234567890")).toHaveLength(0);
  });

  it.each(["1", "test", "a".repeat(15), "has space 1234567", "semi;colon123456", "a".repeat(256)])(
    "rejects weak or malformed key %j",
    async (key) => {
      expect((await check(key)).length).toBeGreaterThan(0);
    },
  );
});

describe("OrdersService.create per-customer coupon limit", () => {
  const coupon = {
    id: "c1",
    code: "WELCOME",
    type: CouponType.FIXED,
    value: "20.00",
    isActive: true,
    expiresAt: null,
    usageLimit: null,
    usageCount: 0,
    usagePerCustomer: 1,
    minOrderAmount: null,
  };

  it("counts a guest's earlier uses by phone, so checking out without an account doesn't reset it", async () => {
    const { service, tx } = build(null, coupon);
    // 1st count = the open guest COD orders of this phone (P2-A-002), 2nd = this coupon's earlier uses
    tx.order.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    await expect(service.create({ ...baseDto, couponCode: "welcome" } as any)).rejects.toThrow(
      "Coupon customer usage limit reached",
    );
    expect(tx.order.count.mock.calls[1][0].where).toMatchObject({
      OR: [{ shippingPhone: "+201012345678" }],
      couponId: "c1",
    });
  });

  it("counts a logged-in user's uses by account OR phone", async () => {
    const { service, tx } = build(null, coupon);
    await service.create({ ...baseDto, couponCode: "WELCOME" } as any, "user-1");
    expect(tx.order.count.mock.calls[0][0].where.OR).toEqual([
      { userId: "user-1" },
      { shippingPhone: "+201012345678" },
    ]);
  });

  it("COUP-01: takes a per-customer advisory lock BEFORE counting earlier uses", async () => {
    const { service, tx } = build(null, coupon);
    const order: string[] = [];
    tx.$executeRaw.mockImplementation(async (_s: unknown, key: string) => {
      order.push(`lock:${key}`);
      return 1;
    });
    tx.order.count.mockImplementation(async () => {
      order.push("count");
      return 0;
    });
    await service.create({ ...baseDto, couponCode: "WELCOME" } as any, "user-1");
    expect(order).toEqual(["lock:coupon:c1:phone:+201012345678", "lock:coupon:c1:user:user-1", "count"]);
  });

  it("COUP-01: no per-customer limit on the coupon means no lock is taken", async () => {
    const { service, tx } = build(null, { ...coupon, usagePerCustomer: null });
    await service.create({ ...baseDto, couponCode: "WELCOME" } as any);
    // (a guest COD order takes its own per-phone lock, P2-A-002; no coupon lock)
    const keys = tx.$executeRaw.mock.calls.map((c: unknown[]) => String(c[1]));
    expect(keys.some((k: string) => k.startsWith("coupon:"))).toBe(false);
  });

  it("allows the first use and applies the discount", async () => {
    const { service, tx } = build(null, coupon);
    await service.create({ ...baseDto, couponCode: "WELCOME" } as any);
    expect(tx.order.create.mock.calls[0][0].data.discount).toBe("20");
  });

  it("ignores cancelled / expired orders when counting", async () => {
    const { service, tx } = build(null, coupon);
    await service.create({ ...baseDto, couponCode: "WELCOME" } as any);
    expect(tx.order.count.mock.calls[1][0].where.status).toEqual({
      notIn: [OrderStatus.CANCELLED, OrderStatus.EXPIRED],
    });
  });
});

describe("OrdersService status changes are compare-and-set (no lost cancel)", () => {
  const order = { id: "o1", status: OrderStatus.PENDING, paymentStatus: "PENDING", paymentMethod: "ONLINE" };

  it("markPaidInTransaction only pays an order still in the status it checked", async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new OrdersService({} as any, { record: jest.fn(), recordStrict: jest.fn() } as any);
    (service as any).findOrderDetailsById = jest.fn().mockResolvedValue({ ...order, status: "PAID" });
    (service as any).emitStatusChanged = jest.fn();
    await service.markPaidInTransaction(tx, "o1");
    expect(tx.order.updateMany.mock.calls[0][0].where).toMatchObject({ id: "o1", status: OrderStatus.PENDING });
  });

  it("markPaidInTransaction refuses (409) when a cancel landed in between, so the webhook retries and flags it", async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    const service = new OrdersService({} as any, { record: jest.fn(), recordStrict: jest.fn() } as any);
    await expect(service.markPaidInTransaction(tx, "o1")).rejects.toThrow(ConflictException);
  });

  it("transitionStatus refuses when the order moved meanwhile instead of overwriting it", async () => {
    const tx: any = {
      order: {
        findUnique: jest.fn().mockResolvedValue({ ...order, status: OrderStatus.CONFIRMED, paymentMethod: "COD" }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findUniqueOrThrow: jest.fn(),
      },
    };
    const service = new OrdersService(
      { $transaction: (fn: any) => fn(tx) } as any,
      { record: jest.fn(), recordStrict: jest.fn() } as any,
    );
    await expect(service.transitionStatus("o1", OrderStatus.PROCESSING, "admin")).rejects.toThrow(/changed meanwhile/);
    expect(tx.order.findUniqueOrThrow).not.toHaveBeenCalled();
  });
});

describe("guest access token is stored as a hash", () => {
  it("creation persists only the hash and hands the plain token back once", async () => {
    const { service, tx } = build(null);
    const result = (await service.create({ ...baseDto, idempotencyKey: undefined } as any)) as unknown as {
      guestAccessToken?: string;
    };
    const data = tx.order.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("guestAccessToken");
    expect(result.guestAccessToken).toMatch(/^[0-9a-f]{64}$/);
    expect(data.guestAccessTokenHash).toBe(hashGuestToken(result.guestAccessToken as string));
    expect(data.guestAccessTokenHash).not.toBe(result.guestAccessToken);
    expect(JSON.stringify(data)).not.toContain(result.guestAccessToken as string);
  });

  it("two orders get two different tokens", async () => {
    const a = (await build(null).service.create({ ...baseDto } as any)) as unknown as { guestAccessToken?: string };
    const b = (await build(null).service.create({ ...baseDto } as any)) as unknown as { guestAccessToken?: string };
    expect(a.guestAccessToken).not.toBe(b.guestAccessToken);
  });

  it("a signed-in customer's order gets no guest token and no hash", async () => {
    const { service, tx } = build(null);
    const result = (await service.create({ ...baseDto } as any, "user-1")) as unknown as { guestAccessToken?: string };
    expect(result.guestAccessToken).toBeUndefined();
    expect(tx.order.create.mock.calls[0][0].data.guestAccessTokenHash).toBeUndefined();
  });
});
