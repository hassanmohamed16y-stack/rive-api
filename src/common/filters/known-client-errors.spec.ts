import { HttpStatus } from "@nestjs/common";
import { HttpExceptionFilter, mapKnownClientError } from "./http-exception.filter";

describe("client errors never become 500", () => {
  it("maps database constraint errors to clear 4xx answers", () => {
    expect(mapKnownClientError({ code: "P2002" })).toEqual({ status: 409, message: expect.any(String) });
    expect(mapKnownClientError({ code: "P2025" })?.status).toBe(404);
    expect(mapKnownClientError({ code: "P2003" })?.status).toBe(409);
    expect(mapKnownClientError({ code: "P2000" })?.status).toBe(400);
    expect(mapKnownClientError({ code: "P2023" })?.status).toBe(400);
  });

  it("maps body-parser errors (broken JSON, body too large)", () => {
    expect(mapKnownClientError({ type: "entity.parse.failed", status: 400, expose: true })).toEqual({
      status: 400,
      message: "Malformed JSON body",
    });
    expect(mapKnownClientError({ type: "entity.too.large", status: 413, expose: true })?.status).toBe(413);
  });

  it("keeps real server problems as 500 (unknown errors, upstream 4xx without expose)", () => {
    expect(mapKnownClientError(new Error("boom"))).toBeNull();
    expect(mapKnownClientError({ statusCode: 401, message: "upstream" })).toBeNull();
    expect(mapKnownClientError(null)).toBeNull();
  });

  it("the global filter answers a duplicate value with 409 JSON and sends no alert", () => {
    const alert = { sendAlert: jest.fn() };
    const filter = new HttpExceptionFilter(alert as any);
    const json = jest.fn();
    const res = { status: jest.fn().mockReturnValue({ json }) };
    const host: any = {
      switchToHttp: () => ({
        getResponse: () => res,
        getRequest: () => ({ method: "POST", url: "/api/v1/admin/products", requestId: "r1" }),
      }),
    };
    filter.catch(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }), host);
    expect(res.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(alert.sendAlert).not.toHaveBeenCalled();
  });
});
