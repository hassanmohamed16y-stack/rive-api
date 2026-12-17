import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { RecordVisitDto } from "./dto/record-visit.dto";
import { looksLikeBot, MinuteCap, viewKey, visitorKey } from "./visit-hash";

const SECRET = "test-secret-of-at-least-16-chars";

describe("D3 visit keys (privacy)", () => {
  it("the same visitor on the same day gets the same key; on another day an unrelated key", () => {
    const a = visitorKey(SECRET, "2026-12-10", "203.0.113.9", "Mozilla/5.0 test");
    expect(visitorKey(SECRET, "2026-12-10", "203.0.113.9", "Mozilla/5.0 test")).toBe(a);
    const b = visitorKey(SECRET, "2026-12-11", "203.0.113.9", "Mozilla/5.0 test");
    expect(b).not.toBe(a);
    // no shared prefix/suffix that would let two days be linked
    expect(b.slice(0, 8)).not.toBe(a.slice(0, 8));
    expect(b.slice(-8)).not.toBe(a.slice(-8));
  });
  it("a different visitor or a different server secret gives a different key", () => {
    const base = visitorKey(SECRET, "2026-12-10", "203.0.113.9", "UA one");
    expect(visitorKey(SECRET, "2026-12-10", "203.0.113.10", "UA one")).not.toBe(base);
    expect(visitorKey(SECRET, "2026-12-10", "203.0.113.9", "UA two")).not.toBe(base);
    expect(visitorKey(SECRET + "x", "2026-12-10", "203.0.113.9", "UA one")).not.toBe(base);
  });
  it("a key is 32 hex characters and never contains the IP or the browser string", () => {
    const k = visitorKey(SECRET, "2026-12-10", "203.0.113.9", "Mozilla/5.0 test");
    expect(k).toMatch(/^[0-9a-f]{32}$/);
    expect(k).not.toContain("203");
  });
  it("a view key depends on the day and the page-view id only", () => {
    expect(viewKey(SECRET, "2026-12-10", "abcdefabcdefabcdef")).toBe(
      viewKey(SECRET, "2026-12-10", "abcdefabcdefabcdef"),
    );
    expect(viewKey(SECRET, "2026-12-10", "abcdefabcdefabcdef")).not.toBe(
      viewKey(SECRET, "2026-12-11", "abcdefabcdefabcdef"),
    );
  });
  it("bots and empty browser strings are not counted", () => {
    expect(looksLikeBot(undefined)).toBe(true);
    expect(looksLikeBot("")).toBe(true);
    expect(looksLikeBot("Googlebot/2.1 (+http://www.google.com/bot.html)")).toBe(true);
    expect(looksLikeBot("Mozilla/5.0 (compatible; bingbot/2.0)")).toBe(true);
    expect(looksLikeBot("curl/8.0.1")).toBe(true);
    expect(
      looksLikeBot("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile Safari"),
    ).toBe(false);
  });
});

describe("D3 per-visitor cap", () => {
  it("allows the cap per minute, then refuses, then starts again next minute", () => {
    const cap = new MinuteCap(3, 100);
    const t = Date.parse("2026-12-10T10:00:10Z");
    expect([1, 2, 3, 4, 5].map(() => cap.allow("k", t))).toEqual([true, true, true, false, false]);
    expect(cap.allow("other", t)).toBe(true);
    expect(cap.allow("k", t + 60_000)).toBe(true);
  });
  it("memory stays bounded: a flood of new keys is refused once the table is full", () => {
    const cap = new MinuteCap(30, 5);
    const t = Date.parse("2026-12-10T10:00:10Z");
    const results = Array.from({ length: 20 }, (_, i) => cap.allow(`k${i}`, t));
    expect(results.filter(Boolean)).toHaveLength(5);
  });
});

describe("D3 request body", () => {
  const check = async (o: object) =>
    validate(plainToInstance(RecordVisitDto, o), { whitelist: true, forbidNonWhitelisted: true });
  const ok = { pageType: "product", referrer: "search", viewId: "0123456789abcdef0123" };
  it("accepts the three category fields", async () => expect(await check(ok)).toHaveLength(0));
  it("refuses a URL, a path or free text as page type or referrer", async () => {
    expect(await check({ ...ok, pageType: "/products/x?utm=1" })).not.toHaveLength(0);
    expect(await check({ ...ok, referrer: "https://evil.example/?q=1" })).not.toHaveLength(0);
  });
  it("refuses extra fields (no url, no user id, no cookie value)", async () => {
    expect(await check({ ...ok, url: "https://x.example/a?b=1" })).not.toHaveLength(0);
    expect(await check({ ...ok, userId: "u1" })).not.toHaveLength(0);
  });
  it("refuses a missing or oversized page-view id", async () => {
    expect(await check({ pageType: "home", referrer: "direct" })).not.toHaveLength(0);
    expect(await check({ ...ok, viewId: "x".repeat(200) })).not.toHaveLength(0);
  });
});
