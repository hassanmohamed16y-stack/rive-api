import { Logger } from "@nestjs/common";
import { EventEmitter } from "events";
import { requestLoggingMiddleware } from "./request-logging.middleware";

describe("requestLoggingMiddleware", () => {
  function createResponse() {
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      setHeader: jest.Mock;
    };
    response.statusCode = 200;
    response.setHeader = jest.fn();
    return response;
  }

  it("includes the client ip in the log entry when request.ip is set", () => {
    const logSpy = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const request = {
      method: "GET",
      path: "/api/v1/products",
      ip: "203.0.113.7",
    } as any;
    const response = createResponse();

    requestLoggingMiddleware(request, response as any, jest.fn());
    response.emit("finish");

    expect(logSpy).toHaveBeenCalledTimes(1);
    const entry = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(entry.ip).toBe("203.0.113.7");

    logSpy.mockRestore();
  });

  it("PRIV-02: the log line carries no query string, body, header, cookie or token: only method, path, status, duration, user id and ip", () => {
    const logSpy = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const request = {
      method: "POST",
      path: "/api/v1/orders/track",
      url: "/api/v1/orders/track?phone=01012345678&email=mona%40example.com",
      originalUrl: "/api/v1/orders/track?phone=01012345678&email=mona%40example.com",
      query: { phone: "01012345678", email: "mona@example.com" },
      body: { customerName: "منى أحمد", shippingPhone: "01012345678", shippingAddress: "12 شارع التحرير" },
      headers: {
        authorization: "Bearer secret-jwt",
        cookie: "rive_at=secret-cookie",
        "x-csrf-token": "secret-csrf",
        "x-order-access-token": "secret-guest",
      },
      ip: "203.0.113.7",
      user: { userId: "u-1" },
    } as any;
    const response = createResponse();

    requestLoggingMiddleware(request, response as any, jest.fn());
    response.emit("finish");

    const line = logSpy.mock.calls[0][0] as string;
    for (const personal of [
      "01012345678",
      "mona",
      "منى",
      "التحرير",
      "secret-jwt",
      "secret-cookie",
      "secret-csrf",
      "secret-guest",
      "phone=",
      "email=",
    ]) {
      expect(line).not.toContain(personal);
    }
    expect(Object.keys(JSON.parse(line)).sort()).toEqual([
      "durationMs",
      "ip",
      "method",
      "requestId",
      "route",
      "statusCode",
      "timestamp",
      "userId",
    ]);

    logSpy.mockRestore();
  });

  it("omits the ip field when request.ip is undefined", () => {
    const logSpy = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    const request = { method: "GET", path: "/api/v1/products" } as any;
    const response = createResponse();

    requestLoggingMiddleware(request, response as any, jest.fn());
    response.emit("finish");

    const entry = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(entry.ip).toBeUndefined();

    logSpy.mockRestore();
  });
});
