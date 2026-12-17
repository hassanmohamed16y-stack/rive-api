import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTrustProxyHops } from "./trust-proxy";

describe("resolveTrustProxyHops (P4-NEW-9)", () => {
  it("defaults to 1 hop (Caddy) when unset or empty", () => {
    expect(resolveTrustProxyHops(undefined)).toBe(1);
    expect(resolveTrustProxyHops("")).toBe(1);
  });

  it("accepts a whole number of hops, 0 meaning trust no proxy header", () => {
    expect(resolveTrustProxyHops("0")).toBe(0);
    expect(resolveTrustProxyHops("2")).toBe(2);
    expect(resolveTrustProxyHops(" 2 ")).toBe(2);
  });

  it.each(["-1", "1.5", "abc", "true", "NaN", "11"])("rejects %s instead of silently trusting everything", (v) => {
    expect(() => resolveTrustProxyHops(v)).toThrow(/TRUST_PROXY_HOPS/);
  });
});

describe("dev docker-compose.yml (P4-NEW-9)", () => {
  const compose = readFileSync(join(__dirname, "../../../docker-compose.yml"), "utf8");

  it("publishes the API port on loopback only, so a forged X-Forwarded-For cannot reach it directly", () => {
    const ports = [...compose.matchAll(/^\s*-\s*"?([^"\n]*:\d+:\d+|\d+:\d+)"?\s*$/gm)].map((m) => m[1]);
    const api = ports.filter((p) => p.endsWith(":3000") || p.includes(":3000:"));
    expect(api.length).toBeGreaterThan(0);
    for (const p of api) expect(p.startsWith("127.0.0.1:")).toBe(true);
  });

  it("states TRUST_PROXY_HOPS explicitly", () => {
    expect(compose).toMatch(/TRUST_PROXY_HOPS:/);
  });
});
