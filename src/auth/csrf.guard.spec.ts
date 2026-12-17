import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { CsrfGuard } from "./csrf.guard";
import {
  CSRF_HEADER,
  accessTokenFromCookie,
  clearAuthCookies,
  csrfMatchesSession,
  csrfTokenForSession,
  parseCookies,
  sameSecret,
  setAuthCookies,
  wantsCookieMode,
} from "./auth-cookies";

const ctx = (req: Record<string, unknown>) =>
  ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;
const TOKEN = "f".repeat(64);
const cookieReq = (over: Record<string, unknown> = {}, headers: Record<string, unknown> = {}) => ({
  method: "POST",
  originalUrl: "/api/v1/orders/o1/status",
  headers: {
    cookie: `rive_at=jwt; rive_csrf=${TOKEN}`,
    origin: "https://admin.example.test",
    [CSRF_HEADER]: TOKEN,
    ...headers,
  },
  ...over,
});

describe("CsrfGuard", () => {
  const guard = new CsrfGuard();
  const env = { ...process.env };
  beforeEach(() => {
    process.env.ADMIN_FRONTEND_URL = "https://admin.example.test";
    process.env.FRONTEND_URL = "https://shop.example.test";
    process.env.NODE_ENV = "production";
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it("allows a cookie request with an allowed Origin and the matching token", () => {
    expect(guard.canActivate(ctx(cookieReq()))).toBe(true);
  });

  it("rejects an Origin that is not ours (admin, shop, or a look-alike), or a missing Origin", () => {
    for (const origin of [
      "https://evil.example",
      "https://admin.example.test.evil.example",
      "http://admin.example.test",
      "null",
      undefined,
    ]) {
      expect(() => guard.canActivate(ctx(cookieReq({}, { origin })))).toThrow(ForbiddenException);
    }
  });

  it("rejects a missing, wrong or truncated token even with a good Origin", () => {
    for (const t of [undefined, "", "0".repeat(64), TOKEN.slice(0, 63), TOKEN + "f"]) {
      expect(() => guard.canActivate(ctx(cookieReq({}, { [CSRF_HEADER]: t })))).toThrow(ForbiddenException);
    }
  });

  it("safe methods, Bearer requests and requests without an auth cookie are not checked", () => {
    expect(guard.canActivate(ctx(cookieReq({ method: "GET" }, { origin: "https://evil.example" })))).toBe(true);
    expect(guard.canActivate(ctx(cookieReq({}, { authorization: "Bearer x", origin: "https://evil.example" })))).toBe(
      true,
    );
    expect(
      guard.canActivate(
        ctx({ method: "POST", originalUrl: "/api/v1/orders", headers: { origin: "https://evil.example" } }),
      ),
    ).toBe(true);
  });

  it("public auth routes are exempt (stale cookies must not lock anyone out), other auth routes are not", () => {
    for (const p of ["/api/v1/auth/login", "/api/v1/auth/2fa/verify", "/api/v1/auth/forgot-password"]) {
      expect(guard.canActivate(ctx(cookieReq({ originalUrl: p }, { origin: "https://evil.example" })))).toBe(true);
    }
    for (const p of [
      "/api/v1/auth/session/refresh",
      "/api/v1/auth/session/logout",
      "/api/v1/auth/change-password",
      "/api/v1/auth/2fa/disable",
    ]) {
      expect(() => guard.canActivate(ctx(cookieReq({ originalUrl: p }, { origin: "https://evil.example" })))).toThrow(
        ForbiddenException,
      );
    }
  });

  it("a query string cannot smuggle a request past the exempt list", () => {
    expect(() =>
      guard.canActivate(
        ctx(
          cookieReq(
            { originalUrl: "/api/v1/orders/x/status?a=/api/v1/auth/login" },
            { origin: "https://evil.example" },
          ),
        ),
      ),
    ).toThrow(ForbiddenException);
  });
});

describe("auth cookie helpers", () => {
  it("parseCookies keeps the first value, ignores garbage, never throws", () => {
    expect(parseCookies("a=1; a=2; b=%E0%A4%A; c=ok")).toEqual({ a: "1", c: "ok" });
    expect(parseCookies(undefined)).toEqual({});
    expect(accessTokenFromCookie({ headers: { cookie: "rive_at=tok" } })).toBe("tok");
    expect(wantsCookieMode({ headers: { "x-auth-mode": "Cookie" } })).toBe(true);
    expect(wantsCookieMode({ headers: {} })).toBe(false);
  });

  it("sameSecret is exact and constant-length safe", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    for (const [a, b] of [
      ["abc", "abd"],
      ["abc", "ab"],
      ["", ""],
      [undefined, "x"],
      ["x", undefined],
    ])
      expect(sameSecret(a, b)).toBe(false);
  });

  it("production cookies are Secure + HttpOnly + Strict; AUTH_COOKIE_SAMESITE=none forces Secure; clearing uses the same paths", () => {
    const calls: Array<[string, string, Record<string, unknown>]> = [];
    const res = {
      cookie: (n: string, v: string, o: Record<string, unknown>) => calls.push([n, v, o]),
      clearCookie: (n: string, o: Record<string, unknown>) => calls.push([n, "", o]),
    };
    process.env.NODE_ENV = "production";
    setAuthCookies(res, { accessToken: "a", refreshToken: "r" }, "c".repeat(64));
    for (const [, , o] of calls) expect(o).toMatchObject({ httpOnly: true, secure: true, sameSite: "strict" });
    expect(calls.map(([n, , o]) => [n, o.path])).toEqual([
      ["rive_at", "/api"],
      ["rive_rt", "/api/v1/auth/session"],
      ["rive_csrf", "/api"],
    ]);
    calls.length = 0;
    clearAuthCookies(res);
    expect(calls.map(([n, , o]) => [n, o.path])).toEqual([
      ["rive_at", "/api"],
      ["rive_rt", "/api/v1/auth/session"],
      ["rive_csrf", "/api"],
    ]);
    calls.length = 0;
    process.env.NODE_ENV = "development";
    process.env.AUTH_COOKIE_SAMESITE = "none";
    setAuthCookies(res, { accessToken: "a", refreshToken: "r" });
    expect(calls[0][2]).toMatchObject({ sameSite: "none", secure: true });
    delete process.env.AUTH_COOKIE_SAMESITE;
  });
});

/** P2b-S2-2 + P2b-S2-17 (batch 3.5). */
describe("CSRF: only the dashboard origin, and a token bound to the session", () => {
  const guard = new CsrfGuard();
  const env = { ...process.env };
  const jwt = (sid?: string) =>
    ["h", Buffer.from(JSON.stringify(sid ? { sid, userId: "u" } : { userId: "u" })).toString("base64url"), "s"].join(
      ".",
    );
  beforeEach(() => {
    process.env.ADMIN_FRONTEND_URL = "https://admin.example.test";
    process.env.FRONTEND_URL = "https://shop.example.test";
    process.env.NODE_ENV = "production";
    process.env.JWT_SECRET = "j".repeat(40);
  });
  afterEach(() => {
    process.env = { ...env };
  });
  const req = (token: string, sid: string | undefined, origin: string) => ({
    method: "POST",
    originalUrl: "/api/v1/orders/o1/status",
    headers: { cookie: `rive_at=${jwt(sid)}; rive_csrf=${token}`, origin, [CSRF_HEADER]: token },
  });

  it("P3-5-S2-2a: the public STORE origin is not trusted for cookie sessions, even with a matching token", () => {
    expect(() => guard.canActivate(ctx(req(TOKEN, undefined, "https://shop.example.test")))).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: "CSRF_ORIGIN" }) }),
    );
  });

  it("P3-5-S2-2b: a cookie session is not usable from the store origin even for reads (the cookie is ignored there)", () => {
    const cookie = `rive_at=tok`;
    expect(accessTokenFromCookie({ headers: { cookie, origin: "https://shop.example.test" } })).toBeNull();
    expect(accessTokenFromCookie({ headers: { cookie, origin: "https://evil.example" } })).toBeNull();
    expect(accessTokenFromCookie({ headers: { cookie, origin: "https://admin.example.test" } })).toBe("tok");
    expect(accessTokenFromCookie({ headers: { cookie } })).toBe("tok"); // no Origin: not a browser CORS request
  });

  it("P3-5-S2-17a: a token signed for THIS session passes; a plain random token (cookie tossing) does not", () => {
    const good = csrfTokenForSession("s1");
    expect(guard.canActivate(ctx(req(good, "s1", "https://admin.example.test")))).toBe(true);
    expect(() => guard.canActivate(ctx(req(TOKEN, "s1", "https://admin.example.test")))).toThrow(ForbiddenException);
  });

  it("P3-5-S2-17b: a token signed for another session is refused", () => {
    const other = csrfTokenForSession("s2");
    expect(() => guard.canActivate(ctx(req(other, "s1", "https://admin.example.test")))).toThrow(ForbiddenException);
  });

  it("P3-5-S2-17c: setAuthCookies issues the session-bound token for the access token's sid", () => {
    const calls: Array<[string, string]> = [];
    const res = { cookie: (n: string, v: string) => calls.push([n, v]), clearCookie: () => undefined };
    const csrf = setAuthCookies(res, { accessToken: jwt("s9"), refreshToken: "r" });
    expect(csrfMatchesSession(csrf, "s9")).toBe(true);
    expect(csrfMatchesSession(csrf, "s1")).toBe(false);
    expect(calls.find(([n]) => n === "rive_csrf")?.[1]).toBe(csrf);
  });
});
