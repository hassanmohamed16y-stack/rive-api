import { redactText, redactUrl } from "./redact";

describe("RIV-REV-063 redaction", () => {
  it.each([
    [
      "/api/v1/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=SECRET123&hub.challenge=42",
      "hub.verify_token=[REDACTED]",
    ],
    ["/auth/verify-email?token=abc.def", "token=[REDACTED]"],
    ["/x?hmac=deadbeef&id=1", "hmac=[REDACTED]&id=1"],
    ["/x?a=1&api_key=k&b=2", "api_key=[REDACTED]&b=2"],
    ["/x?hub%2Everify_token=zzz", "hub%2Everify_token=[REDACTED]"],
  ])("masks credentials in %s", (url, expected) => {
    const out = redactUrl(url);
    expect(out).toContain(expected);
    expect(out).not.toMatch(/SECRET123|abc\.def|deadbeef|=k&|zzz/);
  });

  it("P3-8-S2-19: camelCase credential names are masked too (accessToken, refreshToken, apiKey ...)", () => {
    const out = redactUrl("/x?accessToken=AAA&refreshToken=BBB&apiKey=CCC&clientSecret=DDD&page=2");
    expect(out).not.toMatch(/AAA|BBB|CCC|DDD/);
    expect(out).toContain("page=2");
    expect(redactUrl("/x?monkey=1&postcode=2")).toBe("/x?monkey=1&postcode=2");
  });

  it("keeps harmless parameters and handles empty/odd input", () => {
    expect(redactUrl("/orders?page=2&limit=20")).toBe("/orders?page=2&limit=20");
    expect(redactUrl("/plain")).toBe("/plain");
    expect(redactUrl(undefined)).toBe("");
    expect(redactUrl("/x?flag&token=1")).toBe("/x?flag&token=[REDACTED]");
  });

  it("scrubs bearer tokens, JWTs and token=value from free text", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdEFGH";
    const out = redactText(`fail Authorization: Bearer ${jwt} and verify_token=ABCDEFGH1 password: hunter22`);
    expect(out).not.toContain("eyJ");
    expect(out).not.toContain("ABCDEFGH1");
    expect(out).not.toContain("hunter22");
  });
});
