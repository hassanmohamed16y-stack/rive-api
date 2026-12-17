/**
 * M-01: exactly one global exception filter, and it reaches the team's AlertService.
 * Real Nest app with the real configureApp(); AlertService and Sentry are mocks.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "test-jwt-secret-min-32-characters-long!!";
jest.mock("@sentry/nestjs", () => ({ captureException: jest.fn(), init: jest.fn() }));

import "reflect-metadata";
import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  INestApplication,
  Module,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { APP_FILTER } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import request from "supertest";
import * as Sentry from "@sentry/nestjs";
import { configureApp } from "../../app.config";
import { AppModule } from "../../app.module";
import { AlertService } from "../../health/alert.service";
import { HttpExceptionFilter } from "./http-exception.filter";
import { PaymobService } from "../../payment/paymob.service";
import { makeLeaseStoreFake } from "../../payment/testing/reconcile-lease.fake.testing";

@Controller("probe")
class ProbeController {
  @Get("boom")
  boom() {
    throw new Error("db password=hunter2 at /srv/app/secret.ts");
  }

  @Get("db")
  db() {
    throw new Error("PrismaClientInitializationError: Can't reach database server at db:5432");
  }

  @Get("missing")
  missing() {
    throw new NotFoundException("Order not found");
  }

  @Get("dup")
  dup() {
    throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
  }

  @Get("coded")
  coded() {
    throw new ConflictException({ message: "Refund outcome unknown", code: "REFUND_OUTCOME_UNKNOWN" });
  }

  @Get("badcode")
  badcode() {
    throw new BadRequestException({ message: "nope", code: "<script>x</script>" });
  }
}

/** A database stand-in for the real PaymobService: one stalled PENDING refund, one stalled PROCESSING refund, one UNKNOWN to list. */
function reconcilePrisma(candidates: unknown[] = []) {
  const stalePending = [{ id: "rf-p", orderId: "o1", status: "PENDING", amountCents: 15000, createdAt: new Date(1) }];
  const staleProcessing = [
    {
      id: "rf-q",
      orderId: "o2",
      status: "PROCESSING",
      amountCents: 15000,
      createdAt: new Date(1),
      processingAt: new Date(1),
    },
  ];
  const unknown = [
    {
      id: "rf-u",
      orderId: "o2",
      status: "UNKNOWN",
      createdAt: new Date(2),
      updatedAt: new Date(3),
      order: { id: "o2", orderNumber: "RIV-2" },
    },
  ];
  const refund = {
    findMany: jest.fn(async ({ where }: { where: { status: unknown } }) => {
      if (where.status === "PENDING") return stalePending;
      if (where.status === "PROCESSING") return staleProcessing;
      return unknown; // { in: [PENDING, PROCESSING, UNKNOWN] }: the list of refunds still not confirmed
    }),
    updateMany: jest.fn(async () => ({ count: 1 })),
  };
  const auditLog = { create: jest.fn(async () => ({})), findMany: jest.fn(async () => []) };
  const prisma: any = {
    refund,
    auditLog,
    reconciliationLeaseStore: makeLeaseStoreFake(),
    order: { findMany: jest.fn(async () => candidates) },
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => cb({ refund, auditLog })),
  };
  return prisma;
}

@Controller("probe")
class ReconcileProbeController {
  private service(candidates: unknown[] = []) {
    return new PaymobService(reconcilePrisma(candidates), {} as never);
  }

  @Get("reconcile-503")
  reconcile503() {
    process.env.PAYMOB_API_KEY = "";
    return this.service().reconcilePayments(2);
  }

  @Get("reconcile-502")
  reconcile502() {
    process.env.PAYMOB_API_KEY = "test-key";
    global.fetch = jest.fn().mockRejectedValue(new Error("network down")) as never;
    return this.service([
      {
        id: "c1",
        orderNumber: "RIV-C1",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-c1",
        totalAmount: "100.00",
        items: [],
      },
      {
        id: "c2",
        orderNumber: "RIV-C2",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-c2",
        totalAmount: "100.00",
        items: [],
      },
      {
        id: "c3",
        orderNumber: "RIV-C3",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-c3",
        totalAmount: "100.00",
        items: [],
      },
      {
        id: "c4",
        orderNumber: "RIV-C4",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-c4",
        totalAmount: "100.00",
        items: [],
      },
      {
        id: "c5",
        orderNumber: "RIV-C5",
        status: "PENDING",
        paymentStatus: "PENDING",
        paymobTransactionId: "tx-c5",
        totalAmount: "100.00",
        items: [],
      },
    ]).reconcilePayments(2);
  }

  @Get("reconcile-ok")
  reconcileOk() {
    process.env.PAYMOB_API_KEY = "test-key";
    return this.service().reconcilePayments(2);
  }

  /** Looks like a reconciliation failure but is an ordinary exception: it must not be able to send details. */
  @Get("reconcile-lookalike")
  lookalike() {
    throw new ServiceUnavailableException({
      message: "x",
      phases: { paymob: "ok", refundRecovery: "ok" },
      complete: true,
      refundRecovery: { released: 5, markedUnknown: 5 },
      unconfirmedRefunds: [],
      secret: "hunter2",
    });
  }
}

async function appWith(alert?: { sendAlert: jest.Mock }) {
  @Module({
    controllers: [ProbeController, ReconcileProbeController],
    providers: alert ? [{ provide: AlertService, useValue: alert }] : [],
  })
  class ProbeModule {}
  const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ logger: false });
  configureApp(app);
  await app.init();
  return app;
}

describe("M-01 exception filter wiring", () => {
  let app: INestApplication | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    jest.clearAllMocks();
  });

  it("M01-01 an unhandled error reaches AlertService once, with the request in the subject", async () => {
    const alert = { sendAlert: jest.fn().mockResolvedValue(true) };
    app = await appWith(alert);
    const res = await request(app.getHttpServer()).get("/probe/boom");
    expect(res.status).toBe(500);
    expect(alert.sendAlert).toHaveBeenCalledTimes(1);
    expect(alert.sendAlert).toHaveBeenCalledWith(
      "UNHANDLED_EXCEPTION",
      "Unhandled Exception on GET /probe/boom",
      expect.any(String),
    );
  });

  it("M01-02 database failures use the DATABASE_FAILURE alert", async () => {
    const alert = { sendAlert: jest.fn().mockResolvedValue(true) };
    app = await appWith(alert);
    await request(app.getHttpServer()).get("/probe/db");
    expect(alert.sendAlert).toHaveBeenCalledWith("DATABASE_FAILURE", "Database Connection Failure", expect.any(String));
  });

  it("M01-03 only one filter handles each error (no duplicate alert or response)", async () => {
    const alert = { sendAlert: jest.fn().mockResolvedValue(true) };
    const spy = jest.spyOn(HttpExceptionFilter.prototype, "catch");
    app = await appWith(alert);
    await request(app.getHttpServer()).get("/probe/boom");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(alert.sendAlert).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("M01-04 the response never exposes the error message or stack", async () => {
    app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
    const res = await request(app.getHttpServer()).get("/probe/boom");
    expect(res.body).toMatchObject({
      statusCode: 500,
      error: "Internal server error",
      path: "/probe/boom",
      method: "GET",
    });
    expect(JSON.stringify(res.body)).not.toMatch(/hunter2|secret\.ts|stack/);
  });

  it("M01-05 Sentry still receives server errors", async () => {
    app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
    await request(app.getHttpServer()).get("/probe/boom");
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it("M01-06 client errors keep their responses and send no alert or Sentry event", async () => {
    const alert = { sendAlert: jest.fn().mockResolvedValue(true) };
    app = await appWith(alert);
    const notFound = await request(app.getHttpServer()).get("/probe/missing");
    expect(notFound.status).toBe(404);
    expect(notFound.body).toMatchObject({ statusCode: 404, error: "Order not found" });
    const dup = await request(app.getHttpServer()).get("/probe/dup");
    expect(dup.status).toBe(409);
    expect(dup.body.error).toBe("A record with this value already exists");
    expect(alert.sendAlert).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("M01-07 an app without AlertService still answers normally", async () => {
    app = await appWith();
    const res = await request(app.getHttpServer()).get("/probe/boom");
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });

  it("M01-08 AppModule no longer registers a second (unused) APP_FILTER", () => {
    const providers = (Reflect.getMetadata("providers", AppModule) ?? []) as Array<{ provide?: unknown }>;
    expect(providers.filter((p) => p?.provide === APP_FILTER)).toHaveLength(0);
  });

  it("M01-09 a machine-readable code on an HttpException reaches the client; anything else is dropped", async () => {
    app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
    const coded = await request(app.getHttpServer()).get("/probe/coded");
    expect(coded.status).toBe(409);
    expect(coded.body).toMatchObject({
      statusCode: 409,
      error: "Refund outcome unknown",
      code: "REFUND_OUTCOME_UNKNOWN",
    });
    const bad = await request(app.getHttpServer()).get("/probe/badcode");
    expect(bad.status).toBe(400);
    expect(bad.body).not.toHaveProperty("code");
    const plain = await request(app.getHttpServer()).get("/probe/missing");
    expect(plain.body).not.toHaveProperty("code");
    const dup = await request(app.getHttpServer()).get("/probe/dup");
    expect(dup.body).not.toHaveProperty("code"); // Prisma's own error code never leaks
  });

  describe("Paymob reconciliation errors over HTTP (real app, real filter, real PaymobService)", () => {
    const realFetch = global.fetch;
    const realKey = process.env.PAYMOB_API_KEY;
    afterEach(() => {
      global.fetch = realFetch;
      if (realKey === undefined) delete process.env.PAYMOB_API_KEY;
      else process.env.PAYMOB_API_KEY = realKey;
    });

    it("H-01 503: Paymob is not configured, the refund recovery still ran, and the body says so (status stays 503)", async () => {
      app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
      const res = await request(app.getHttpServer()).get("/probe/reconcile-503");
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({
        statusCode: 503,
        path: "/probe/reconcile-503",
        method: "GET",
        error: "Paymob API key is not configured",
        phases: { paymob: "not_configured", refundRecovery: "ok" },
        complete: false,
        refundRecovery: { released: 1, markedUnknown: 1 },
      });
      expect(res.body.unconfirmedRefunds).toEqual([
        {
          orderId: "o2",
          orderNumber: "RIV-2",
          lastEntry: "payment.refund_unconfirmed",
          at: "1970-01-01T00:00:00.003Z",
          refundId: "rf-u",
          status: "UNKNOWN",
        },
      ]);
      expect(res.body).not.toHaveProperty("message");
      expect(res.body).not.toHaveProperty("code");
    });

    it("H-02 502: every Paymob lookup failed, the refund recovery still ran, and the body says so (status stays 502)", async () => {
      app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
      const res = await request(app.getHttpServer()).get("/probe/reconcile-502");
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({
        statusCode: 502,
        error: expect.stringMatching(/5 out of 5 provider calls failed/),
        phases: { paymob: "failed", refundRecovery: "ok" },
        complete: false,
        refundRecovery: { released: 1, markedUnknown: 1 },
      });
      expect(Array.isArray(res.body.unconfirmedRefunds)).toBe(true);
    });

    it("H-03 the details sent are exactly the names and types the dashboard reads (Admin paymentsApi.ts)", async () => {
      app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
      const { body } = await request(app.getHttpServer()).get("/probe/reconcile-503");
      expect(["ok", "failed", "not_configured"]).toContain(body.phases.paymob);
      expect(["ok", "failed"]).toContain(body.phases.refundRecovery);
      expect(typeof body.complete).toBe("boolean");
      expect(
        Number.isInteger(body.refundRecovery.released) && Number.isInteger(body.refundRecovery.markedUnknown),
      ).toBe(true);
      const item = body.unconfirmedRefunds[0];
      expect(typeof item.orderId).toBe("string");
      expect(typeof item.orderNumber).toBe("string");
      expect(typeof item.lastEntry).toBe("string");
      expect(typeof item.at).toBe("string"); // an ISO string over JSON, which is what the dashboard reads
      expect(Object.keys(body).sort()).toEqual(
        [
          "complete",
          "error",
          "method",
          "path",
          "phases",
          "refundRecovery",
          "requestId",
          "statusCode",
          "timestamp",
          "unconfirmedRefunds",
        ]
          .filter((k) => k !== "requestId" || "requestId" in body)
          .sort(),
      );
    });

    it("H-04 a successful reconciliation keeps its 200 body, with phases and complete", async () => {
      app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
      const res = await request(app.getHttpServer()).get("/probe/reconcile-ok");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        checkedCount: 0,
        repairedCount: 0,
        failedChecks: 0,
        phases: { paymob: "ok", refundRecovery: "ok" },
        complete: true,
        refundRecovery: { released: 1, markedUnknown: 1 },
      });
    });

    it("H-05 an ordinary 503 with the same field names sends none of them, and no secret", async () => {
      app = await appWith({ sendAlert: jest.fn().mockResolvedValue(true) });
      const res = await request(app.getHttpServer()).get("/probe/reconcile-lookalike");
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ statusCode: 503, error: "x" });
      for (const k of ["phases", "complete", "refundRecovery", "unconfirmedRefunds"])
        expect(res.body).not.toHaveProperty(k);
      expect(JSON.stringify(res.body)).not.toContain("hunter2");
    });
  });
});
