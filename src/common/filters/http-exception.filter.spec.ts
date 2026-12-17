import {
  ArgumentsHost,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { HttpExceptionFilter, mapKnownClientError } from "./http-exception.filter";

jest.mock("@sentry/nestjs", () => ({ captureException: jest.fn() }));
import * as Sentry from "@sentry/nestjs";

function host(request: Record<string, unknown> = {}) {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const req = { url: "/api/v1/x", method: "GET", requestId: "req-1", ...request };
  const argumentsHost = {
    switchToHttp: () => ({ getResponse: () => ({ status }), getRequest: () => req }),
  } as unknown as ArgumentsHost;
  return { argumentsHost, status, json };
}

describe("mapKnownClientError", () => {
  it.each([
    ["P2002", 409, "A record with this value already exists"],
    ["P2025", 404, "Record not found"],
    ["P2001", 404, "Record not found"],
    ["P2003", 409, "This record is linked to other data"],
    ["P2000", 400, "A value is too long"],
    ["P2006", 400, "Invalid value"],
    ["P2007", 400, "Invalid value"],
    ["P2023", 400, "Invalid value"],
  ])("maps Prisma %s", (code, status, message) => {
    expect(mapKnownClientError({ code })).toEqual({ status, message });
  });

  it("maps body-parser errors", () => {
    expect(mapKnownClientError({ type: "entity.parse.failed" })).toEqual({
      status: 400,
      message: "Malformed JSON body",
    });
    expect(mapKnownClientError({ type: "entity.too.large" })).toEqual({
      status: 413,
      message: "Request body is too large",
    });
  });

  it("maps exposed http-errors 4xx but never echoes their message", () => {
    expect(mapKnownClientError({ expose: true, status: 415, message: "secret detail" })).toEqual({
      status: 415,
      message: "Bad request",
    });
    expect(mapKnownClientError({ expose: true, statusCode: 400 })?.status).toBe(400);
  });

  it("does NOT map errors from outside services (expose missing) or non-4xx", () => {
    expect(mapKnownClientError({ status: 400 })).toBeNull();
    expect(mapKnownClientError({ expose: true, status: 500 })).toBeNull();
    expect(mapKnownClientError({ expose: true, status: 399 })).toBeNull();
    expect(mapKnownClientError({ expose: true, status: 400.5 })).toBeNull();
  });

  it("returns null for unknown / non-object inputs", () => {
    expect(mapKnownClientError(null)).toBeNull();
    expect(mapKnownClientError(undefined)).toBeNull();
    expect(mapKnownClientError("boom")).toBeNull();
    expect(mapKnownClientError(42)).toBeNull();
    expect(mapKnownClientError({ code: "P9999" })).toBeNull();
    expect(mapKnownClientError(new Error("x"))).toBeNull();
  });
});

describe("HttpExceptionFilter", () => {
  beforeEach(() => jest.clearAllMocks());

  it("passes HttpException status and string message through", () => {
    const { argumentsHost, status, json } = host();
    new HttpExceptionFilter().catch(new NotFoundException("Order not found"), argumentsHost);
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 404,
        error: "Order not found",
        requestId: "req-1",
        path: "/api/v1/x",
        method: "GET",
      }),
    );
  });

  it("reports only the first validation message when message is an array", () => {
    const { argumentsHost, json } = host();
    new HttpExceptionFilter().catch(
      new BadRequestException(["name must be a string", "age must be positive"]),
      argumentsHost,
    );
    expect(json.mock.calls[0][0].error).toBe("name must be a string");
  });

  it("handles a plain-string HttpException response", () => {
    const { argumentsHost, json } = host();
    new HttpExceptionFilter().catch(new ForbiddenException(), argumentsHost);
    expect(json.mock.calls[0][0].statusCode).toBe(403);
    expect(typeof json.mock.calls[0][0].error).toBe("string");
  });

  it("turns Prisma unique violations into 409, not 500, and sends no alert", () => {
    const alert = { sendAlert: jest.fn() };
    const { argumentsHost, status } = host();
    new HttpExceptionFilter(alert as never).catch({ code: "P2002", meta: { target: ["email"] } }, argumentsHost);
    expect(status).toHaveBeenCalledWith(409);
    expect(alert.sendAlert).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("hides internals of unexpected errors behind a generic 500 message", () => {
    const { argumentsHost, json } = host();
    new HttpExceptionFilter().catch(new Error("password=hunter2 at /srv/app/secret.ts"), argumentsHost);
    const body = json.mock.calls[0][0];
    expect(body.statusCode).toBe(500);
    expect(body.error).toBe("Internal server error");
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect(body).not.toHaveProperty("stack");
  });

  it("reports 500s to Sentry and raises an UNHANDLED_EXCEPTION alert", () => {
    const alert = { sendAlert: jest.fn() };
    const { argumentsHost } = host();
    const error = new Error("kaboom");
    new HttpExceptionFilter(alert as never).catch(error, argumentsHost);
    expect(Sentry.captureException).toHaveBeenCalledWith(error);
    expect(alert.sendAlert).toHaveBeenCalledWith(
      "UNHANDLED_EXCEPTION",
      expect.stringContaining("GET /api/v1/x"),
      expect.any(String),
    );
  });

  it("classifies database-looking failures as DATABASE_FAILURE", () => {
    const alert = { sendAlert: jest.fn() };
    const { argumentsHost } = host();
    new HttpExceptionFilter(alert as never).catch(new Error("Can't reach database server"), argumentsHost);
    expect(alert.sendAlert).toHaveBeenCalledWith("DATABASE_FAILURE", "Database Connection Failure", expect.any(String));
  });

  it("does not alert or call Sentry for 4xx HttpExceptions", () => {
    const alert = { sendAlert: jest.fn() };
    const { argumentsHost } = host();
    new HttpExceptionFilter(alert as never).catch(new BadRequestException("bad"), argumentsHost);
    expect(alert.sendAlert).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it("still responds when Sentry itself throws", () => {
    (Sentry.captureException as jest.Mock).mockImplementationOnce(() => {
      throw new Error("sentry down");
    });
    const { argumentsHost, status } = host();
    expect(() => new HttpExceptionFilter().catch(new Error("x"), argumentsHost)).not.toThrow();
    expect(status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
  });

  it("works without an AlertService (it is optional)", () => {
    const { argumentsHost, status } = host();
    expect(() => new HttpExceptionFilter().catch(new Error("x"), argumentsHost)).not.toThrow();
    expect(status).toHaveBeenCalledWith(500);
  });

  it("includes an ISO timestamp and tolerates a missing requestId", () => {
    const { argumentsHost, json } = host({ requestId: undefined });
    new HttpExceptionFilter().catch(new BadRequestException("x"), argumentsHost);
    const body = json.mock.calls[0][0];
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
    expect(body.requestId).toBeUndefined();
  });

  it("RIV-REV-063: credentials in the query string never reach the response, log or alert", () => {
    const alertService = { sendAlert: jest.fn() };
    const filter = new HttpExceptionFilter(alertService as never);
    const logSpy = jest.spyOn((filter as any).logger, "error").mockImplementation(() => undefined);
    const { argumentsHost, json } = host({
      url: "/api/v1/whatsapp/webhook?hub.verify_token=TOPSECRET&hub.challenge=1",
    });
    filter.catch(new Error("boom Bearer abcdefghijklmnop token=ZZZZ9999"), argumentsHost);
    const body = json.mock.calls[0][0];
    expect(body.path).toContain("hub.verify_token=[REDACTED]");
    expect(JSON.stringify(body)).not.toContain("TOPSECRET");
    expect(String(logSpy.mock.calls[0][0])).not.toContain("TOPSECRET");
    const [, subject, details] = alertService.sendAlert.mock.calls[0];
    expect(subject + details).not.toMatch(/TOPSECRET|abcdefghijklmnop|ZZZZ9999/);
  });
});

describe("HttpExceptionFilter rate-limit logging (P4-NEW-10)", () => {
  const tooMany = () => new HttpException("ThrottlerException: Too Many Requests", 429);

  afterEach(() => jest.restoreAllMocks());

  it("never logs a 429 as ERROR, and still answers 429", () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    jest.spyOn(Logger.prototype, "warn").mockImplementation();
    jest.spyOn(Logger.prototype, "debug").mockImplementation();
    const { argumentsHost, status } = host();
    new HttpExceptionFilter().catch(tooMany(), argumentsHost);
    expect(status).toHaveBeenCalledWith(429);
    expect(error).not.toHaveBeenCalled();
  });

  it("writes at most one WARN per client and path per minute, the rest go to debug", () => {
    jest.spyOn(Logger.prototype, "error").mockImplementation();
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    const debug = jest.spyOn(Logger.prototype, "debug").mockImplementation();
    const filter = new HttpExceptionFilter();
    for (let i = 0; i < 500; i++) filter.catch(tooMany(), host({ ip: "203.0.113.9" }).argumentsHost);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(debug).toHaveBeenCalledTimes(499);
    filter.catch(tooMany(), host({ ip: "203.0.113.10" }).argumentsHost);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("keeps other 4xx at their current level (ERROR) so nothing else changes", () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    new HttpExceptionFilter().catch(new NotFoundException("x"), host().argumentsHost);
    expect(error).toHaveBeenCalledTimes(1);
  });
});
