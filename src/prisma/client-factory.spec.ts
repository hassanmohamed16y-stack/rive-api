import { prismaPoolOptions, urlHints } from "./client-factory";

describe("client factory settings", () => {
  it("defaults: 10 connections, 5 s connect timeout, 30 s idle", () => {
    expect(prismaPoolOptions({}, undefined)).toEqual({
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 30000,
    });
  });
  it("env overrides win; junk falls back to the default", () => {
    expect(
      prismaPoolOptions(
        { DATABASE_POOL_MAX: "4", DATABASE_CONNECT_TIMEOUT_MS: "1500", DATABASE_IDLE_TIMEOUT_MS: "x" } as never,
        undefined,
      ),
    ).toEqual({ max: 4, connectionTimeoutMillis: 1500, idleTimeoutMillis: 30000 });
  });
  it("an old Prisma URL still sets the pool size and schema", () => {
    const url = "postgresql://u:p@h:5432/d?schema=app&connection_limit=20";
    expect(urlHints(url)).toEqual({ connectionLimit: 20, schema: "app" });
    expect(prismaPoolOptions({}, url).max).toBe(20);
    expect(urlHints("not a url")).toEqual({});
  });
});
