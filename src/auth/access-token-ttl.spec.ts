import {
  DEFAULT_ACCESS_TOKEN_SECONDS,
  MAX_ACCESS_TOKEN_SECONDS,
  resolveAccessTokenTtlSeconds,
} from "./access-token-ttl.util";

describe("access token lifetime", () => {
  it("is short by default and never longer than one hour", () => {
    expect(resolveAccessTokenTtlSeconds(undefined)).toBe(DEFAULT_ACCESS_TOKEN_SECONDS);
    expect(resolveAccessTokenTtlSeconds("15m")).toBe(900);
    expect(resolveAccessTokenTtlSeconds("30s")).toBe(30);
    expect(resolveAccessTokenTtlSeconds("7d")).toBe(MAX_ACCESS_TOKEN_SECONDS);
    expect(resolveAccessTokenTtlSeconds("2h")).toBe(MAX_ACCESS_TOKEN_SECONDS);
  });

  it("ignores broken values", () => {
    expect(resolveAccessTokenTtlSeconds("forever")).toBe(DEFAULT_ACCESS_TOKEN_SECONDS);
    expect(resolveAccessTokenTtlSeconds("0m")).toBe(DEFAULT_ACCESS_TOKEN_SECONDS);
    expect(resolveAccessTokenTtlSeconds("-5m")).toBe(DEFAULT_ACCESS_TOKEN_SECONDS);
  });
});
