import { cookieFlags } from "./auth-cookies";

describe("RIV-REV-066 Secure cookies outside local environments", () => {
  it.each([
    ["production", true],
    ["staging", true],
    ["qa", true],
    ["", true],
    ["development", false],
    ["test", false],
  ])("NODE_ENV=%s -> secure=%s", (nodeEnv, secure) => {
    expect(cookieFlags({ NODE_ENV: nodeEnv }).secure).toBe(secure);
  });

  it("a cloud deployment is never local, even with NODE_ENV=development", () => {
    expect(cookieFlags({ NODE_ENV: "development", RAILWAY_ENVIRONMENT: "x" }).secure).toBe(true);
    expect(cookieFlags({ NODE_ENV: "test", RENDER: "true" }).secure).toBe(true);
  });

  it("AUTH_COOKIE_SECURE=false cannot weaken a non-local environment; =true strengthens a local one; SameSite=None is always secure", () => {
    expect(cookieFlags({ NODE_ENV: "staging", AUTH_COOKIE_SECURE: "false" }).secure).toBe(true);
    expect(cookieFlags({ NODE_ENV: "development", AUTH_COOKIE_SECURE: "true" }).secure).toBe(true);
    expect(cookieFlags({ NODE_ENV: "development", AUTH_COOKIE_SAMESITE: "none" }).secure).toBe(true);
  });
});
