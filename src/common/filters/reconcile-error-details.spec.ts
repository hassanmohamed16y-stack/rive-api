/**
 * Paymob reconciliation failures (502 / 503) keep their safe details through the REAL global HttpExceptionFilter,
 * and nothing else from an exception's response ever reaches the client. Local mocks only: no network, no database.
 */
import {
  ArgumentsHost,
  BadGatewayException,
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { HttpExceptionFilter } from "./http-exception.filter";
import { attachReconcileDetails, readReconcileDetails, sanitizeReconcileDetails } from "./reconcile-error-details";

jest.mock("@sentry/nestjs", () => ({ captureException: jest.fn() }));

function run(exception: unknown) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const req = { url: "/api/v1/payments/reconcile", method: "POST", requestId: "req-9" };
  const host = {
    switchToHttp: () => ({ getResponse: () => ({ status }), getRequest: () => req }),
  } as unknown as ArgumentsHost;
  new HttpExceptionFilter().catch(exception, host);
  return { status: status.mock.calls[0][0] as number, body: json.mock.calls[0][0] as Record<string, unknown> };
}

const goodDetails = () => ({
  phases: { paymob: "not_configured", refundRecovery: "ok" },
  complete: false,
  refundRecovery: { released: 1, markedUnknown: 2 },
  unconfirmedRefunds: [
    {
      orderId: "cm0o1",
      orderNumber: "RIV-1",
      lastEntry: "payment.refund_unconfirmed",
      at: new Date("2026-11-15T10:00:00Z"),
      refundId: "rf1",
      status: "UNKNOWN",
    },
  ],
});
const marked = (Exc: new (r: object) => HttpException, response: object = {}, details: unknown = goodDetails()) =>
  attachReconcileDetails(new Exc({ message: "Paymob API key is not configured", ...response }), details);

describe("reconciliation details through the real filter", () => {
  it("1. a 503 reconciliation failure sends phases, complete, refundRecovery and unconfirmedRefunds", () => {
    const { status, body } = run(marked(ServiceUnavailableException));
    expect(status).toBe(503);
    expect(body).toMatchObject({
      statusCode: 503,
      requestId: "req-9",
      path: "/api/v1/payments/reconcile",
      method: "POST",
      error: "Paymob API key is not configured",
      phases: { paymob: "not_configured", refundRecovery: "ok" },
      complete: false,
      refundRecovery: { released: 1, markedUnknown: 2 },
    });
    expect(body.unconfirmedRefunds).toEqual([
      {
        orderId: "cm0o1",
        orderNumber: "RIV-1",
        lastEntry: "payment.refund_unconfirmed",
        at: "2026-11-15T10:00:00.000Z",
        refundId: "rf1",
        status: "UNKNOWN",
      },
    ]);
    expect(typeof body.timestamp).toBe("string");
  });

  it("2. a 502 reconciliation failure sends the same details", () => {
    const { status, body } = run(
      marked(
        BadGatewayException,
        { message: "Paymob reconciliation failed: 3 out of 3 provider calls failed" },
        { ...goodDetails(), phases: { paymob: "failed", refundRecovery: "ok" } },
      ),
    );
    expect(status).toBe(502);
    expect(body).toMatchObject({
      error: "Paymob reconciliation failed: 3 out of 3 provider calls failed",
      phases: { paymob: "failed", refundRecovery: "ok" },
      refundRecovery: { released: 1, markedUnknown: 2 },
    });
  });

  it("3. the HTTP status stays 502 / 503, never 200", () => {
    expect(run(marked(ServiceUnavailableException)).status).toBe(503);
    expect(run(marked(BadGatewayException)).status).toBe(502);
  });

  it("4. error and code keep their old meaning", () => {
    const { body } = run(marked(BadGatewayException, { message: "boom", code: "SOME_CODE" }));
    expect(body.error).toBe("boom");
    expect(body.code).toBe("SOME_CODE");
    // without a code there is no code key
    expect("code" in run(marked(BadGatewayException)).body).toBe(false);
  });

  it("5. refundRecovery: null arrives as null, not {} and not zeros", () => {
    const { body } = run(
      marked(
        BadGatewayException,
        {},
        {
          phases: { paymob: "failed", refundRecovery: "failed" },
          complete: false,
          refundRecovery: null,
          unconfirmedRefunds: null,
        },
      ),
    );
    expect(body.refundRecovery).toBeNull();
    expect(body.unconfirmedRefunds).toBeNull();
    expect(body.phases).toEqual({ paymob: "failed", refundRecovery: "failed" });
  });

  it("6. complete: false arrives as false (and true as true)", () => {
    expect(run(marked(BadGatewayException, {}, { complete: false })).body.complete).toBe(false);
    expect(run(marked(BadGatewayException, {}, { complete: true })).body.complete).toBe(true);
  });

  it("7. absent fields are not invented", () => {
    const { body } = run(marked(BadGatewayException, {}, { complete: false }));
    for (const k of ["phases", "refundRecovery", "unconfirmedRefunds"]) expect(k in body).toBe(false);
    const empty = run(marked(BadGatewayException, {}, {})).body;
    for (const k of ["phases", "complete", "refundRecovery", "unconfirmedRefunds"]) expect(k in empty).toBe(false);
  });

  it("8. values of the wrong type are not passed", () => {
    const { body } = run(
      marked(
        BadGatewayException,
        {},
        {
          phases: { paymob: "weird", refundRecovery: "ok" },
          complete: "yes",
          refundRecovery: { released: -1, markedUnknown: 2 },
          unconfirmedRefunds: "all of them",
        },
      ),
    );
    for (const k of ["phases", "complete", "refundRecovery", "unconfirmedRefunds"]) expect(k in body).toBe(false);
    for (const bad of [
      { released: 1.5, markedUnknown: 0 },
      { released: "1", markedUnknown: 0 },
      { released: 1 },
      "x",
      [],
      0,
    ]) {
      expect("refundRecovery" in run(marked(BadGatewayException, {}, { refundRecovery: bad })).body).toBe(false);
    }
    for (const bad of [
      { paymob: "ok" },
      { refundRecovery: "ok" },
      { paymob: "ok", refundRecovery: "weird" },
      "ok",
      null,
    ]) {
      expect("phases" in run(marked(BadGatewayException, {}, { phases: bad })).body).toBe(false);
    }
    // one bad refund item: the whole list is left out (the dashboard then says it could not read it, never "none")
    const list = run(
      marked(BadGatewayException, {}, { unconfirmedRefunds: [goodDetails().unconfirmedRefunds[0], { orderId: 5 }] }),
    ).body;
    expect("unconfirmedRefunds" in list).toBe(false);
  });

  it("9. a plain exception whose body merely has the same field names cannot leak them", () => {
    for (const Exc of [
      BadGatewayException,
      ServiceUnavailableException,
      ConflictException,
      InternalServerErrorException,
    ]) {
      const { body } = run(
        new Exc({
          message: "x",
          phases: { paymob: "ok", refundRecovery: "ok" },
          complete: true,
          refundRecovery: { released: 9, markedUnknown: 9 },
          unconfirmedRefunds: [],
        }),
      );
      for (const k of ["phases", "complete", "refundRecovery", "unconfirmedRefunds"]) expect(k in body).toBe(false);
    }
    // not even a look-alike property on the exception object
    const lookalike = Object.assign(new BadGatewayException("x"), {
      phases: { paymob: "ok", refundRecovery: "ok" },
      refundRecovery: { released: 1, markedUnknown: 1 },
    });
    expect("phases" in run(lookalike).body).toBe(false);
    // and a forged symbol key does nothing (the marker is private to this module)
    const forged = Object.assign(new BadGatewayException("x"), {
      [Symbol("rive.reconcileErrorDetails")]: goodDetails(),
    });
    expect("phases" in run(forged).body).toBe(false);
  });

  it("10. stack, secret, internalDetails, debug and other junk never appear, at the top level or inside the fields", () => {
    const dirty = {
      ...goodDetails(),
      stack: "Error: x\n    at /srv/app/secret.ts:1",
      secret: "hunter2",
      internalDetails: { dsn: "postgres://u:p@h/db" },
      debug: true,
      authorization: "Bearer abc",
      refundRecovery: { released: 1, markedUnknown: 2, secret: "hunter2", stack: "s" },
      unconfirmedRefunds: [
        { ...goodDetails().unconfirmedRefunds[0], secret: "hunter2", customerPhone: "+201000000000" },
      ],
      phases: { paymob: "failed", refundRecovery: "ok", debug: "x" },
    };
    const { body } = run(marked(BadGatewayException, { message: "m", stack: "S", secret: "hunter2" }, dirty));
    const text = JSON.stringify(body);
    for (const leak of [
      "hunter2",
      "stack",
      "secret",
      "internalDetails",
      "debug",
      "authorization",
      "Bearer",
      "postgres://",
      "customerPhone",
      "+2010",
    ]) {
      expect(text).not.toContain(leak);
    }
    expect(Object.keys(body).sort()).toEqual([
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
    ]);
    expect(Object.keys(body.refundRecovery as object).sort()).toEqual(["markedUnknown", "released"]);
    expect(Object.keys((body.unconfirmedRefunds as object[])[0]).sort()).toEqual([
      "at",
      "lastEntry",
      "orderId",
      "orderNumber",
      "refundId",
      "status",
    ]);
  });

  it("the details are only sent with a 502 / 503 status, even from a marked exception", () => {
    for (const exc of [
      new BadRequestException({ message: "x" }),
      new ConflictException({ message: "x" }),
      new InternalServerErrorException({ message: "x" }),
      new HttpException({ message: "x" }, 504),
    ]) {
      const { status, body } = run(attachReconcileDetails(exc as HttpException, goodDetails()));
      expect([400, 409, 500, 504]).toContain(status);
      for (const k of ["phases", "complete", "refundRecovery", "unconfirmedRefunds"]) expect(k in body).toBe(false);
    }
  });

  it("11. ordinary 4xx and 500 answers keep their old shape", () => {
    const four = run(new BadRequestException("bad input"));
    expect(four.status).toBe(400);
    expect(Object.keys(four.body).sort()).toEqual(["error", "method", "path", "requestId", "statusCode", "timestamp"]);
    const five = run(new Error("db password=hunter2"));
    expect(five.status).toBe(500);
    expect(five.body.error).toBe("Internal server error");
    expect(JSON.stringify(five.body)).not.toContain("hunter2");
    const coded = run(new ConflictException({ message: "Refund outcome unknown", code: "REFUND_OUTCOME_UNKNOWN" }));
    expect(coded.body).toMatchObject({
      statusCode: 409,
      error: "Refund outcome unknown",
      code: "REFUND_OUTCOME_UNKNOWN",
    });
  });

  it("12. a 502 / 503 without reconciliation details looks exactly as before", () => {
    for (const [Exc, code] of [
      [ServiceUnavailableException, 503],
      [BadGatewayException, 502],
    ] as const) {
      const { status, body } = run(new Exc("upstream down"));
      expect(status).toBe(code);
      expect(Object.keys(body).sort()).toEqual(["error", "method", "path", "requestId", "statusCode", "timestamp"]);
      expect(body.error).toBe("upstream down");
    }
  });

  it("the marker is not part of the exception's own response or JSON", () => {
    const exc = marked(ServiceUnavailableException);
    expect(Object.keys(exc)).not.toContain("Symbol(rive.reconcileErrorDetails)");
    expect(JSON.stringify(exc.getResponse())).not.toContain("rive.reconcileErrorDetails");
    expect(readReconcileDetails(exc, 503)).toMatchObject({ complete: false });
    expect(readReconcileDetails(exc, 400)).toBeUndefined();
    expect(readReconcileDetails(new Error("x"), 503)).toBeUndefined();
  });

  it("oversized or malformed lists are left out, not truncated into something misleading", () => {
    const item = goodDetails().unconfirmedRefunds[0];
    expect(
      sanitizeReconcileDetails({ unconfirmedRefunds: Array.from({ length: 2001 }, () => item) }).unconfirmedRefunds,
    ).toBeUndefined();
    expect(
      sanitizeReconcileDetails({ unconfirmedRefunds: [{ ...item, orderId: "x".repeat(200) }] }).unconfirmedRefunds,
    ).toBeUndefined();
    expect(
      sanitizeReconcileDetails({ unconfirmedRefunds: [{ ...item, at: "not-a-date-but-ok-string" }] })
        .unconfirmedRefunds,
    ).toHaveLength(1);
    expect(
      sanitizeReconcileDetails({ unconfirmedRefunds: [{ ...item, at: new Date("nope") }] }).unconfirmedRefunds,
    ).toBeUndefined();
    expect(sanitizeReconcileDetails(null)).toEqual({});
    expect(sanitizeReconcileDetails("phases")).toEqual({});
  });
});
