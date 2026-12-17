import { CallHandler, ExecutionContext } from "@nestjs/common";
import { lastValueFrom, of, throwError } from "rxjs";
import {
  REVALIDATE_DEBOUNCE_MS,
  STOREFRONT_WRITE_PATH,
  StorefrontRevalidateInterceptor,
} from "./storefront-revalidate.interceptor";

const ctx = (method: string, url: string, user: unknown = { id: "a" }) =>
  ({ switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, user }) }) }) as unknown as ExecutionContext;
const ok: CallHandler = { handle: () => of({}) };

describe("StorefrontRevalidateInterceptor", () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as never;
    process.env.STORE_REVALIDATE_URL = "http://store.internal/api/revalidate";
    process.env.STORE_REVALIDATE_SECRET = "s3cret-value";
  });
  afterEach(() => {
    jest.useRealTimers();
    global.fetch = realFetch;
    delete process.env.STORE_REVALIDATE_URL;
    delete process.env.STORE_REVALIDATE_SECRET;
  });
  const call = async (c: ExecutionContext, h: CallHandler = ok) =>
    lastValueFrom(new StorefrontRevalidateInterceptor().intercept(c, h)).catch(() => undefined);

  it("an admin product edit triggers one call with the secret header after the debounce", async () => {
    await call(ctx("PATCH", "/api/v1/products/abc"));
    expect(fetchMock).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].headers["x-revalidate-secret"]).toBe("s3cret-value");
  });

  it("a burst of edits through one interceptor instance is one call", async () => {
    const i = new StorefrontRevalidateInterceptor();
    for (let n = 0; n < 5; n++) await lastValueFrom(i.intercept(ctx("PUT", `/api/v1/products/${n}`), ok));
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["GET", "/api/v1/products", { id: "a" }],
    ["POST", "/api/v1/orders", { id: "a" }], // selling stock must never purge the cache
    ["POST", "/api/v1/auth/login", { id: "a" }],
    ["POST", "/api/v1/products/abc", null], // not authenticated (rejected earlier anyway)
  ])("%s %s does not trigger a refresh", async (method, url, user) => {
    await call(ctx(method, url, user));
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a failed admin request does not trigger a refresh", async () => {
    await call(ctx("PATCH", "/api/v1/products/abc"), { handle: () => throwError(() => new Error("400")) });
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("without the two variables nothing is sent", async () => {
    delete process.env.STORE_REVALIDATE_URL;
    await call(ctx("PATCH", "/api/v1/products/abc"));
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a store that is down or answers 500 never breaks the admin's request", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(call(ctx("DELETE", "/api/v1/categories/x"))).resolves.toBeDefined();
    await jest.advanceTimersByTimeAsync(REVALIDATE_DEBOUNCE_MS + 10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("the path list covers the catalog and nothing private", () => {
    for (const ok of [
      "/api/v1/products",
      "/api/v1/products/1/variants",
      "/api/v1/settings/site",
      "/api/v1/shipping-zones/2",
    ])
      expect(STOREFRONT_WRITE_PATH.test(ok)).toBe(true);
    for (const no of [
      "/api/v1/orders",
      "/api/v1/customers/1",
      "/api/v1/settings/enforce-2fa",
      "/api/v1/auth/login",
      "/api/v1/payments/refund",
    ])
      expect(STOREFRONT_WRITE_PATH.test(no)).toBe(false);
  });
});
