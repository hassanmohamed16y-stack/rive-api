import { isLocalOnlyEnvironment } from "./environment";

describe("isLocalOnlyEnvironment", () => {
  it.each(["development", "test"])("is local for NODE_ENV=%s", (env) => {
    expect(isLocalOnlyEnvironment(env, {})).toBe(true);
  });

  it.each(["production", "staging", "qa", "", "Production", "TEST"])(
    "is NOT local for NODE_ENV=%p (strict by default)",
    (env) => {
      expect(isLocalOnlyEnvironment(env, {})).toBe(false);
    },
  );

  it.each([
    "RAILWAY_ENVIRONMENT",
    "RAILWAY_PROJECT_ID",
    "RAILWAY_SERVICE_ID",
    "RAILWAY_STATIC_URL",
    "RENDER",
    "HEROKU",
  ])("a cloud marker (%s) overrides NODE_ENV=development", (marker) => {
    expect(isLocalOnlyEnvironment("development", { [marker]: "1" })).toBe(false);
    expect(isLocalOnlyEnvironment("test", { [marker]: "1" })).toBe(false);
  });

  it("an unset NODE_ENV is strict (checked via process.env, since undefined triggers the default argument)", () => {
    const saved = process.env.NODE_ENV;
    delete process.env.NODE_ENV;
    try {
      expect(isLocalOnlyEnvironment(undefined, {})).toBe(false);
    } finally {
      process.env.NODE_ENV = saved;
    }
  });

  it("ignores an empty-string cloud marker", () => {
    expect(isLocalOnlyEnvironment("test", { RENDER: "" })).toBe(true);
  });
});
