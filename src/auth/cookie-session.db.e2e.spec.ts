process.env.JWT_SECRET = "test-jwt-secret-min-32-characters-long!!";
process.env.ADMIN_FRONTEND_URL = "https://admin.example.test";
process.env.FRONTEND_URL = "https://shop.example.test";

import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard } from "@nestjs/throttler";
import request from "supertest";
import * as bcrypt from "bcrypt";
import { PrismaClient, UserRole } from "../generated/prisma/client";
import { AppModule } from "../app.module";
import { configureApp } from "../app.config";
import { createPrismaClient } from "../prisma/client-factory";

/**
 * ADMIN-TOK-01: dashboard cookie sessions on the real AppModule + PostgreSQL.
 * Covers XSS (HttpOnly), CSRF (Origin + header), session fixation, refresh rotation / replay and logout.
 */
const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

const ORIGIN = "https://admin.example.test";
const EVIL = "https://evil.example";

describeWithDatabase("dashboard cookie sessions (real PostgreSQL)", () => {
  const tag = `ck${Date.now()}`;
  const email = `${tag}@example.com`;
  const password = "Password123!";
  let app: INestApplication;
  let server: ReturnType<INestApplication["getHttpServer"]>;
  let db: PrismaClient;
  let userId = "";

  const cookieJar = (res: request.Response) => {
    const jar: Record<string, string> = {};
    const raw = (res.headers["set-cookie"] as unknown as string[] | undefined) ?? [];
    for (const line of raw) {
      const [pair] = line.split(";");
      const i = pair.indexOf("=");
      jar[pair.slice(0, i)] = pair.slice(i + 1);
    }
    return { jar, raw };
  };
  const header = (jar: Record<string, string>) =>
    Object.entries(jar)
      .filter(([, v]) => v)
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  const loginCookie = async (extraCookie = "") =>
    request(server)
      .post("/api/v1/auth/login")
      .set("X-Auth-Mode", "cookie")
      .set("Origin", ORIGIN)
      .set("Cookie", extraCookie)
      .send({ email, password });

  beforeAll(async () => {
    jest.spyOn(ThrottlerGuard.prototype as never, "shouldSkip").mockResolvedValue(true as never);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureApp(app);
    await app.init();
    server = app.getHttpServer();
    db = createPrismaClient();
    const hash = await bcrypt.hash(password, 4);
    userId = (
      await db.user.create({ data: { email, fullName: "Cookie QA", passwordHash: hash, role: UserRole.CUSTOMER } })
    ).id;
  });

  afterAll(async () => {
    if (db) {
      await db.refreshToken.deleteMany({ where: { userId } });
      await db.auditLog.deleteMany({ where: { userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.$disconnect();
    }
    await app?.close();
  });

  it("login in cookie mode: three HttpOnly cookies with tight paths, tokens NOT in the body (XSS cannot read them)", async () => {
    const res = await loginCookie();
    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.body.authMode).toBe("cookie");
    expect(res.body.csrfToken).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
    expect(res.body.user.email).toBe(email);
    const { raw } = cookieJar(res);
    const line = (name: string) => raw.find((l) => l.startsWith(`${name}=`)) ?? "";
    for (const name of ["rive_at", "rive_rt", "rive_csrf"]) {
      expect(line(name)).toMatch(/HttpOnly/i);
      expect(line(name)).toMatch(/SameSite=Strict/i);
    }
    expect(line("rive_at")).toMatch(/Path=\/api(;|$)/);
    expect(line("rive_rt")).toMatch(/Path=\/api\/v1\/auth\/session/); // the refresh token is not even sent to other routes
    expect(line("rive_csrf")).toContain(res.body.csrfToken);
  });

  it("login without the header is unchanged: tokens in the body, no cookies (storefront, scripts, n8n)", async () => {
    const res = await request(server).post("/api/v1/auth/login").send({ email, password });
    expect(res.status).toBe(201);
    expect(typeof res.body.accessToken).toBe("string");
    expect(typeof res.body.refreshToken).toBe("string");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("a cookie alone authenticates a GET; a Bearer token still works", async () => {
    const { jar } = cookieJar(await loginCookie());
    expect((await request(server).get("/api/v1/auth/me").set("Cookie", header(jar))).status).toBe(200);
    const legacy = await request(server).post("/api/v1/auth/login").send({ email, password });
    expect(
      (await request(server).get("/api/v1/auth/me").set("Authorization", `Bearer ${legacy.body.accessToken}`)).status,
    ).toBe(200);
  });

  describe("CSRF: an unsafe request authenticated only by the cookie", () => {
    const url = "/api/v1/auth/sessions/revoke-others";
    let jar: Record<string, string>;
    let csrf: string;
    beforeAll(async () => {
      const res = await loginCookie();
      jar = cookieJar(res).jar;
      csrf = res.body.csrfToken;
    });

    it("from another site (Origin evil) -> 403 even with the right token (CORS refuses it first; the guard's own Origin check is in csrf.guard.spec.ts)", async () => {
      const res = await request(server)
        .post(url)
        .set("Cookie", header(jar))
        .set("Origin", EVIL)
        .set("X-CSRF-Token", csrf);
      expect(res.status).toBe(403);
    });

    it("no Origin header at all -> 403", async () => {
      expect((await request(server).post(url).set("Cookie", header(jar)).set("X-CSRF-Token", csrf)).status).toBe(403);
    });

    it("right Origin but no token, or a wrong token -> 403 CSRF_TOKEN", async () => {
      expect((await request(server).post(url).set("Cookie", header(jar)).set("Origin", ORIGIN)).status).toBe(403);
      const wrong = await request(server)
        .post(url)
        .set("Cookie", header(jar))
        .set("Origin", ORIGIN)
        .set("X-CSRF-Token", "0".repeat(64));
      expect(wrong.status).toBe(403);
      expect(JSON.stringify(wrong.body)).toContain("CSRF_TOKEN");
    });

    it("right Origin and token -> allowed", async () => {
      const res = await request(server)
        .post(url)
        .set("Cookie", header(jar))
        .set("Origin", ORIGIN)
        .set("X-CSRF-Token", csrf);
      expect(res.status).toBe(200);
    });

    it("a Bearer request is not a cookie request: no CSRF header needed even if cookies are present", async () => {
      const legacy = await request(server).post("/api/v1/auth/login").send({ email, password });
      const res = await request(server)
        .post(url)
        .set("Authorization", `Bearer ${legacy.body.accessToken}`)
        .set("Cookie", header(jar));
      expect(res.status).toBe(200);
    });

    it("stale or planted cookies never block signing in", async () => {
      const res = await loginCookie("rive_at=stale; rive_rt=stale; rive_csrf=planted");
      expect(res.status).toBe(201);
    });
  });

  it("session fixation: a planted CSRF cookie is replaced, never adopted; every login gets a new refresh token", async () => {
    const planted = "a".repeat(64);
    const first = await loginCookie(`rive_csrf=${planted}`);
    expect(first.body.csrfToken).not.toBe(planted);
    expect(cookieJar(first).jar.rive_csrf).toBe(first.body.csrfToken);
    const second = await loginCookie();
    expect(cookieJar(second).jar.rive_rt).not.toBe(cookieJar(first).jar.rive_rt);
    expect(second.body.csrfToken).not.toBe(first.body.csrfToken);
  });

  it("refresh rotates the cookies; replaying the old refresh cookie fails and clears the session", async () => {
    const login = await loginCookie();
    const { jar } = cookieJar(login);
    const noCsrf = await request(server)
      .post("/api/v1/auth/session/refresh")
      .set("Cookie", header(jar))
      .set("Origin", ORIGIN);
    expect(noCsrf.status).toBe(403);
    const ok = await request(server)
      .post("/api/v1/auth/session/refresh")
      .set("Cookie", header(jar))
      .set("Origin", ORIGIN)
      .set("X-CSRF-Token", login.body.csrfToken);
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toBeUndefined();
    const next = cookieJar(ok).jar;
    expect(next.rive_rt).toBeTruthy();
    expect(next.rive_rt).not.toBe(jar.rive_rt);
    const replay = await request(server)
      .post("/api/v1/auth/session/refresh")
      .set("Cookie", header(jar))
      .set("Origin", ORIGIN)
      .set("X-CSRF-Token", login.body.csrfToken);
    expect(replay.status).toBe(401);
    expect((replay.headers["set-cookie"] as unknown as string[]).join(";")).toMatch(/rive_rt=;/);
  });

  it("logout revokes the refresh token and clears all three cookies; it needs the CSRF header", async () => {
    const login = await loginCookie();
    const { jar } = cookieJar(login);
    expect(
      (await request(server).post("/api/v1/auth/session/logout").set("Cookie", header(jar)).set("Origin", ORIGIN))
        .status,
    ).toBe(403);
    const out = await request(server)
      .post("/api/v1/auth/session/logout")
      .set("Cookie", header(jar))
      .set("Origin", ORIGIN)
      .set("X-CSRF-Token", login.body.csrfToken);
    expect(out.status).toBe(200);
    const cleared = (out.headers["set-cookie"] as unknown as string[]).join(";");
    for (const n of ["rive_at=;", "rive_rt=;", "rive_csrf=;"]) expect(cleared).toContain(n);
    const after = await request(server)
      .post("/api/v1/auth/session/refresh")
      .set("Cookie", header(jar))
      .set("Origin", ORIGIN)
      .set("X-CSRF-Token", login.body.csrfToken);
    expect(after.status).toBe(401);
  });

  it("GET /auth/session/csrf returns the value of the current session (after a page reload) and 401 without one; never cached", async () => {
    const login = await loginCookie();
    const { jar } = cookieJar(login);
    const res = await request(server).get("/api/v1/auth/session/csrf").set("Cookie", header(jar));
    expect(res.status).toBe(200);
    expect(res.body.csrfToken).toBe(login.body.csrfToken);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect((await request(server).get("/api/v1/auth/session/csrf")).status).toBe(401);
  });

  it("CORS preflight lets the dashboard send the two new headers with credentials, and nobody else", async () => {
    const ok = await request(server)
      .options("/api/v1/auth/session/refresh")
      .set("Origin", ORIGIN)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "x-csrf-token,x-auth-mode,content-type");
    expect(ok.status).toBeLessThan(300);
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    expect(String(ok.headers["access-control-allow-headers"]).toLowerCase()).toContain("x-csrf-token");
    const bad = await request(server)
      .options("/api/v1/auth/session/refresh")
      .set("Origin", EVIL)
      .set("Access-Control-Request-Method", "POST");
    expect(bad.status).toBe(403);
  });
});
