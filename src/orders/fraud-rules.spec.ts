import { OrderStatus, PaymentMethod } from "../generated/prisma/client";
import { OrdersService } from "./orders.service";
import { evaluateFraud, fraudConfigFromEnv, fraudNoteText, type FraudSignals } from "./fraud-rules";

const base: FraudSignals = {
  phone: "01000000001",
  customerName: "منى أحمد",
  isCod: true,
  total: 900,
  otherOrdersLast24h: 0,
  cancelledLast30d: 0,
  deliveredEver: 0,
};
const cfg = (env: Record<string, string> = {}) => fraudConfigFromEnv({ FRAUD_RULES_MODE: "flag", ...env });

describe("T11 fraud rules (pure)", () => {
  it("FR-1 default and unknown values mean OFF (only exactly 'flag' turns it on)", () => {
    expect(fraudConfigFromEnv({}).mode).toBe("off");
    for (const v of ["", "on", "true", "block", "FLAG ", "flagged", "1"]) {
      const m = fraudConfigFromEnv({ FRAUD_RULES_MODE: v }).mode;
      expect(m).toBe(v.trim().toLowerCase() === "flag" ? "flag" : "off");
    }
  });

  it("FR-2 an ordinary order scores 0 and is not flagged", () => {
    expect(evaluateFraud(base, cfg())).toEqual({ score: 0, reasons: [], flagged: false });
  });

  it("FR-3 each rule adds its weight; one weak signal alone stays under the default threshold of 50", () => {
    expect(evaluateFraud({ ...base, otherOrdersLast24h: 4 }, cfg())).toMatchObject({ score: 40, flagged: false });
    expect(evaluateFraud({ ...base, cancelledLast30d: 2 }, cfg())).toMatchObject({ score: 30, flagged: false });
    expect(evaluateFraud({ ...base, total: 5000 }, cfg())).toMatchObject({ score: 30, flagged: false });
    expect(evaluateFraud({ ...base, customerName: "aaaaaa" }, cfg())).toMatchObject({ score: 20, flagged: false });
    expect(evaluateFraud({ ...base, customerName: "123 456" }, cfg()).reasons.map((r) => r.code)).toEqual([
      "JUNK_NAME",
    ]);
  });

  it("FR-4 combined signals reach the threshold; a delivered history removes the high-COD rule; prepaid never triggers it", () => {
    const v = evaluateFraud({ ...base, otherOrdersLast24h: 5, cancelledLast30d: 3 }, cfg());
    expect(v).toMatchObject({ score: 70, flagged: true });
    expect(evaluateFraud({ ...base, total: 9000, deliveredEver: 1 }, cfg()).score).toBe(0);
    expect(evaluateFraud({ ...base, total: 9000, isCod: false }, cfg()).score).toBe(0);
  });

  it("FR-5 a blocked phone (digits compared, formatting ignored) is flagged on its own", () => {
    const c = cfg({ FRAUD_BLOCKED_PHONES: "+20 100 000 0001 , 01111111111" });
    expect(c.blockedPhones.has("201000000001")).toBe(true);
    expect(evaluateFraud({ ...base, phone: "201000000001" }, c)).toMatchObject({ flagged: true, score: 100 });
    expect(evaluateFraud({ ...base, phone: "01000000001" }, c).flagged).toBe(false); // different digits: not the same number
  });

  it("FR-6 thresholds are configurable; nonsense values fall back to the defaults", () => {
    expect(cfg({ FRAUD_MIN_SCORE: "20" }).minScore).toBe(20);
    expect(evaluateFraud({ ...base, customerName: "aaaaaa" }, cfg({ FRAUD_MIN_SCORE: "20" })).flagged).toBe(true);
    for (const bad of ["abc", "-5", "0", ""])
      expect(cfg({ FRAUD_MIN_SCORE: bad, FRAUD_HIGH_COD_EGP: bad })).toMatchObject({ minScore: 50, highCodEgp: 5000 });
  });

  it("FR-7 the staff note carries codes and scores, never the phone number or the name", () => {
    const v = evaluateFraud({ ...base, otherOrdersLast24h: 5, cancelledLast30d: 3 }, cfg());
    const text = fraudNoteText(v);
    expect(text).toContain("[VELOCITY]");
    expect(text).toContain("[REPEAT_CANCELLER]");
    expect(text).not.toContain(base.phone);
    expect(text).not.toContain(base.customerName);
  });
});

describe("T11 wiring in OrdersService.create (flag only, never changes the order)", () => {
  const order = {
    id: "o1",
    shippingPhone: "01000000001",
    customerName: "منى أحمد",
    paymentMethod: PaymentMethod.COD,
    totalAmount: 900,
  };
  function make(counts: number[]) {
    const count = jest.fn();
    counts.forEach((n) => count.mockResolvedValueOnce(n));
    const prisma: any = { order: { count }, internalNote: { create: jest.fn().mockResolvedValue({}) } };
    return { service: new OrdersService(prisma, { record: jest.fn() } as any) as any, prisma };
  }
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void>) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      await fn();
    } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  };

  it("FR-8 mode off (the default): no query, no note", async () => {
    const { service, prisma } = make([9, 9, 0]);
    await withEnv({ FRAUD_RULES_MODE: undefined }, () => service.flagIfSuspicious(order));
    expect(prisma.order.count).not.toHaveBeenCalled();
    expect(prisma.internalNote.create).not.toHaveBeenCalled();
  });

  it("FR-9 mode flag + suspicious: exactly one internal note on the order, nothing else is written", async () => {
    const { service, prisma } = make([5, 3, 0]);
    await withEnv({ FRAUD_RULES_MODE: "flag" }, () => service.flagIfSuspicious(order));
    expect(prisma.internalNote.create).toHaveBeenCalledTimes(1);
    const arg = prisma.internalNote.create.mock.calls[0][0].data;
    expect(arg).toMatchObject({ entityType: "Order", entityId: "o1" });
    expect(arg.content).toContain("VELOCITY");
    expect(prisma.order.count.mock.calls[0][0].where.id).toEqual({ not: "o1" }); // the order itself is not counted
    expect(prisma.order.count.mock.calls[1][0].where.status.in).toEqual([OrderStatus.CANCELLED, OrderStatus.EXPIRED]);
  });

  it("FR-10 mode flag + ordinary order: no note; a failing query never throws into the order", async () => {
    const quiet = make([0, 0, 1]);
    await withEnv({ FRAUD_RULES_MODE: "flag" }, () => quiet.service.flagIfSuspicious(order));
    expect(quiet.prisma.internalNote.create).not.toHaveBeenCalled();
    const broken = make([]);
    broken.prisma.order.count.mockRejectedValue(new Error("db down"));
    await withEnv({ FRAUD_RULES_MODE: "flag" }, async () => {
      await expect(broken.service.flagIfSuspicious(order)).resolves.toBeUndefined();
    });
  });
});
