import { emailUsageKey, normalizeEmailForUsage } from "./email-key";

describe("emailUsageKey", () => {
  it("EK-1 case, spaces and +tags give one key", () => {
    const k = emailUsageKey("shopper@example.com");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(emailUsageKey("  Shopper@Example.COM ")).toBe(k);
    expect(emailUsageKey("shopper+x@example.com")).toBe(k);
  });
  it("EK-1b Gmail ignores dots in the local name (and googlemail is gmail); other domains keep their dots", () => {
    expect(emailUsageKey("a.b.c@gmail.com")).toBe(emailUsageKey("abc@gmail.com"));
    expect(emailUsageKey("A.B+x@googlemail.com")).toBe(emailUsageKey("ab@gmail.com"));
    expect(emailUsageKey("a.b@example.com")).not.toBe(emailUsageKey("ab@example.com"));
    expect(emailUsageKey("a@gmail.com")).not.toBe(emailUsageKey("b@gmail.com"));
  });

  it("EK-2 different mailboxes give different keys", () => {
    expect(emailUsageKey("a@example.com")).not.toBe(emailUsageKey("b@example.com"));
    expect(emailUsageKey("a@example.com")).not.toBe(emailUsageKey("a@example.org"));
  });
  it("EK-3 missing or malformed addresses have no key", () => {
    for (const bad of [
      undefined,
      null,
      "",
      "  ",
      "nope",
      "@x.com",
      "a@",
      "+tag@x.com",
      "a@nodot",
      "a".repeat(260) + "@x.com",
    ]) {
      expect(emailUsageKey(bad as never)).toBeNull();
    }
    expect(normalizeEmailForUsage("A+b@X.com")).toBe("a@x.com");
  });
  it("EK-4 the key does not contain the address", () => {
    expect(emailUsageKey("shopper@example.com")).not.toContain("shopper");
  });
});
