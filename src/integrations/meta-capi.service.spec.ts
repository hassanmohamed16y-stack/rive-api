import { Logger } from "@nestjs/common";
import * as http from "http";
import { AddressInfo } from "net";
import {
  buildPurchaseEvent,
  MetaCapiService,
  normalizeEmailForMeta,
  normalizePhoneForMeta,
  sha256Hex,
} from "./meta-capi.service";

type Row = {
  id: string;
  orderNumber: string;
  customerEmail: string | null;
  shippingPhone: string | null;
  totalAmount: string;
  updatedAt: Date;
  adsConsent: boolean;
  paymentStatus: string;
  status: string;
  metaPurchaseSentAt: Date | null;
  metaPurchaseAttemptAt: Date | null;
  metaPurchaseRejectedAt: Date | null;
};

const row = (o: Partial<Row> = {}): Row => ({
  id: "o1",
  orderNumber: "RIV-1",
  customerEmail: "  Buyer@Example.COM ",
  shippingPhone: "+201012345678",
  totalAmount: "250.50",
  updatedAt: new Date(),
  adsConsent: true,
  paymentStatus: "PAID",
  status: "PAID",
  metaPurchaseSentAt: null,
  metaPurchaseAttemptAt: null,
  metaPurchaseRejectedAt: null,
  ...o,
});

/** In-memory stand-in for the two Prisma calls the service uses, applying the same filters the real query has. */
function fakePrisma(rows: Row[]) {
  const eligible = (r: Row, where: any) =>
    r.adsConsent === where.adsConsent &&
    r.paymentStatus === where.paymentStatus &&
    !where.status.notIn.includes(r.status) &&
    r.metaPurchaseSentAt === null &&
    r.metaPurchaseRejectedAt === where.metaPurchaseRejectedAt;
  return {
    order: {
      findMany: async ({ where }: any) => rows.filter((r) => eligible(r, where)),
      updateMany: async ({ where, data }: any) => {
        const r = rows.find(
          (x) => x.id === where.id && x.metaPurchaseSentAt === null && x.metaPurchaseAttemptAt === null,
        );
        if (!r) return { count: 0 };
        Object.assign(r, data);
        return { count: 1 };
      },
      update: async ({ where, data }: any) =>
        Object.assign(
          rows.find((x) => x.id === where.id)!,
          data,
        ),
    },
  } as any;
}

describe("Meta CAPI Purchase", () => {
  let server: http.Server;
  let received: { url: string; body: string }[];
  let respond: number[];
  const env = { ...process.env };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        received.push({ url: req.url ?? "", body });
        res.statusCode = respond.length ? respond.shift()! : 200;
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    received = [];
    respond = [];
    process.env.META_CAPI_ENABLED = "true";
    process.env.META_PIXEL_ID = "111222333";
    process.env.META_CAPI_ACCESS_TOKEN = "tok_local_fake_value";
    process.env.META_CAPI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v21.0`;
    process.env.FRONTEND_URL = "https://shop.example.test";
    delete process.env.META_CAPI_TEST_EVENT_CODE;
  });
  afterEach(() => {
    process.env = { ...env };
    jest.restoreAllMocks();
  });

  it("normalises e-mail and phone", () => {
    expect(normalizeEmailForMeta("  Buyer@Example.COM ")).toBe("buyer@example.com");
    expect(normalizeEmailForMeta("nope")).toBeNull();
    expect(normalizePhoneForMeta("+20 101-234-5678")).toBe("201012345678");
    expect(normalizePhoneForMeta("01012345678")).toBe("201012345678");
    expect(normalizePhoneForMeta("0020 1012345678")).toBe("201012345678");
    expect(normalizePhoneForMeta("123")).toBeNull();
  });

  it("sends a hashed Purchase with the shared event_id, and the body holds no raw e-mail or phone", async () => {
    const rows = [row()];
    const out = await new MetaCapiService(fakePrisma(rows)).sweep();
    expect(out).toEqual({ enabled: true, sent: 1, failed: 0 });
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe("/v21.0/111222333/events");
    const raw = received[0].body;
    expect(raw).not.toMatch(/buyer@example\.com/i);
    expect(raw).not.toContain("01012345678");
    expect(raw).not.toContain("1012345678");
    const ev = JSON.parse(raw).data[0];
    expect(ev.event_name).toBe("Purchase");
    expect(ev.event_id).toBe("purchase-RIV-1");
    expect(ev.user_data.em).toEqual([sha256Hex("buyer@example.com")]);
    expect(ev.user_data.ph).toEqual([sha256Hex("201012345678")]);
    expect(ev.custom_data).toEqual({ currency: "EGP", value: 250.5 });
    expect(rows[0].metaPurchaseSentAt).toBeInstanceOf(Date);
  });

  it("sends nothing without explicit ads consent", async () => {
    const out = await new MetaCapiService(fakePrisma([row({ adsConsent: false })])).sweep();
    expect(out.sent).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("COD not yet collected (payment still PENDING) sends nothing; collected sends once", async () => {
    const rows = [row({ paymentStatus: "PENDING", status: "SHIPPED" })];
    const svc = new MetaCapiService(fakePrisma(rows));
    await svc.sweep();
    expect(received).toHaveLength(0);
    rows[0].paymentStatus = "PAID";
    await svc.sweep();
    expect(received).toHaveLength(1);
  });

  it.each(["CANCELLED", "REFUNDED", "EXPIRED"])("a %s order sends nothing", async (status) => {
    await new MetaCapiService(fakePrisma([row({ status })])).sweep();
    expect(received).toHaveLength(0);
  });

  it("a 4xx refusal marks the order rejected: never tried again, and 50 refused orders do not block a new one", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const old = Array.from({ length: 50 }, (_, i) =>
      row({ id: `old${i}`, orderNumber: `RIV-OLD${i}`, updatedAt: new Date(Date.now() - 3_600_000 + i) }),
    );
    const rows = [...old];
    const svc = new MetaCapiService(fakePrisma(rows));
    respond = Array(50).fill(400);
    expect(await svc.sweep()).toEqual({ enabled: true, sent: 0, failed: 50 });
    expect(received).toHaveLength(50); // a 4xx is not retried inside the sweep
    expect(rows.every((r) => r.metaPurchaseRejectedAt instanceof Date && r.metaPurchaseSentAt === null)).toBe(true);
    rows.forEach((r) => (r.metaPurchaseAttemptAt = null)); // even once the claim has expired
    received = [];
    rows.push(row({ id: "fresh", orderNumber: "RIV-FRESH" }));
    expect(await svc.sweep()).toEqual({ enabled: true, sent: 1, failed: 0 });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0].body).data[0].event_id).toBe("purchase-RIV-FRESH");
    expect(warn).toHaveBeenCalled();
  });

  it("a 429 is not a refusal: it stays eligible", async () => {
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const rows = [row()];
    respond = [429, 429, 429];
    await new MetaCapiService(fakePrisma(rows)).sweep();
    expect(rows[0].metaPurchaseRejectedAt).toBeNull();
  });

  it("never sends the same order twice", async () => {
    const svc = new MetaCapiService(fakePrisma([row()]));
    await svc.sweep();
    await svc.sweep();
    expect(received).toHaveLength(1);
  });

  it("is off by default and when the pixel id or token is missing", async () => {
    for (const k of ["META_CAPI_ENABLED", "META_PIXEL_ID", "META_CAPI_ACCESS_TOKEN"]) {
      const saved = process.env[k];
      if (k === "META_CAPI_ENABLED") process.env[k] = "false";
      else delete process.env[k];
      const out = await new MetaCapiService(fakePrisma([row()])).sweep();
      expect(out.enabled).toBe(false);
      process.env[k] = saved;
    }
    expect(received).toHaveLength(0);
  });

  it("retries a 5xx a bounded number of times, then leaves it unsent; a WARN never contains the token or personal data", async () => {
    respond = [500, 500, 500];
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const rows = [row()];
    const out = await new MetaCapiService(fakePrisma(rows)).sweep();
    expect(out).toEqual({ enabled: true, sent: 0, failed: 1 });
    expect(received).toHaveLength(3);
    expect(rows[0].metaPurchaseSentAt).toBeNull();
    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("o1");
    expect(logged).not.toContain("tok_local_fake_value");
    expect(logged).not.toMatch(/buyer|1012345678/i);
  });

  it("a network failure is swallowed (never throws)", async () => {
    process.env.META_CAPI_BASE_URL = "http://127.0.0.1:1/v21.0";
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await expect(new MetaCapiService(fakePrisma([row()])).sweep()).resolves.toEqual({
      enabled: true,
      sent: 0,
      failed: 1,
    });
  });

  it("includes test_event_code only when configured", async () => {
    process.env.META_CAPI_TEST_EVENT_CODE = "TEST123";
    await new MetaCapiService(fakePrisma([row()])).sweep();
    expect(JSON.parse(received[0].body).test_event_code).toBe("TEST123");
  });

  it("buildPurchaseEvent omits user_data fields it cannot normalise", () => {
    const ev = buildPurchaseEvent({ ...row(), customerEmail: null, shippingPhone: "x" }, "https://s.test");
    expect(ev.user_data).toEqual({});
  });
});
