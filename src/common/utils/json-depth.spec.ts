import { MAX_JSON_DEPTH, assertJsonDepth, jsonDepth } from "./json-depth";

const buf = (s: string) => Buffer.from(s, "utf8");

describe("JSON depth guard (INJ-4)", () => {
  it("measures real payloads", () => {
    expect(jsonDepth(buf('{"items":[{"productVariantId":"a","quantity":1}],"customerName":"x"}'))).toBe(3);
    expect(jsonDepth(buf("[]"))).toBe(1);
    expect(jsonDepth(buf("123"))).toBe(0);
  });

  it("brackets inside strings do not count, even with escaped quotes", () => {
    expect(
      jsonDepth(
        buf('{"note":"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[ \\" {{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{{"}'),
      ),
    ).toBe(1);
  });

  it(`accepts exactly ${MAX_JSON_DEPTH} levels and refuses one more, with the error the 400 handler already understands`, () => {
    expect(() => assertJsonDepth(buf("[".repeat(MAX_JSON_DEPTH) + "]".repeat(MAX_JSON_DEPTH)))).not.toThrow();
    try {
      assertJsonDepth(buf("[".repeat(MAX_JSON_DEPTH + 1) + "]".repeat(MAX_JSON_DEPTH + 1)));
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toMatchObject({ type: "entity.parse.failed", status: 400 });
    }
  });

  it("a megabyte of opening brackets is refused quickly and stops reading early", () => {
    const body = buf("[".repeat(1_000_000));
    const t = Date.now();
    expect(() => assertJsonDepth(body)).toThrow();
    expect(Date.now() - t).toBeLessThan(200);
  });
});
