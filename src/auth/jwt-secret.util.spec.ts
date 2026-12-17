import { DEV_ONLY_JWT_SECRET, JWT_ALGORITHM, resolveJwtSecret } from "./jwt-secret.util";

describe("resolveJwtSecret", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("pins HS256", () => expect(JWT_ALGORITHM).toBe("HS256"));

  it("returns the configured secret in every environment", () => {
    process.env.JWT_SECRET = "s3cret";
    process.env.NODE_ENV = "production";
    expect(resolveJwtSecret()).toBe("s3cret");
  });

  it("falls back to the dev secret only in development/test", () => {
    delete process.env.JWT_SECRET;
    for (const env of ["development", "test"]) {
      process.env.NODE_ENV = env;
      expect(resolveJwtSecret()).toBe(DEV_ONLY_JWT_SECRET);
    }
  });

  it("refuses to boot without JWT_SECRET in production / unset NODE_ENV", () => {
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = "production";
    expect(() => resolveJwtSecret()).toThrow(/JWT_SECRET is required/);
    delete process.env.NODE_ENV;
    expect(() => resolveJwtSecret()).toThrow(/JWT_SECRET is required/);
  });

  it("refuses the dev fallback on a cloud host even when NODE_ENV=test", () => {
    delete process.env.JWT_SECRET;
    process.env.NODE_ENV = "test";
    process.env.RAILWAY_ENVIRONMENT = "production";
    expect(() => resolveJwtSecret()).toThrow();
  });

  it("treats an empty JWT_SECRET as missing", () => {
    process.env.JWT_SECRET = "";
    process.env.NODE_ENV = "production";
    expect(() => resolveJwtSecret()).toThrow();
  });
});
