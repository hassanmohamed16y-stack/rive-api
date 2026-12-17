import { sanitizeUserText } from "./text-input";

const one = { maxLength: 80 };
const multi = { maxLength: 2000, multiline: true };

describe("sanitizeUserText", () => {
  it("TI-1 plain Arabic and Latin text is kept as typed", () => {
    expect(sanitizeUserText("جودة ممتازة وتوصيل سريع 👍", multi)).toBe("جودة ممتازة وتوصيل سريع 👍");
    expect(sanitizeUserText("Aisha R. & Co", one)).toBe("Aisha R. & Co"); // not HTML-escaped (display layer does that)
  });
  it("TI-2 markup is removed, also when nested to rebuild itself", () => {
    expect(sanitizeUserText("hi <b>there</b>", one)).toBe("hi there");
    expect(sanitizeUserText("a<script>alert(1)</script>b", one)).toBe("aalert(1)b");
    expect(sanitizeUserText("<<b>script>x", one)).not.toMatch(/<\s*script/i);
    expect(sanitizeUserText("x<!-- hidden -->y", one)).toBe("xy");
    expect(sanitizeUserText("<img src=x onerror=alert(1)>ok", one)).toBe("ok");
  });
  it("TI-3 control, bidi-override and zero-width characters are removed", () => {
    expect(sanitizeUserText("a\u0000b\u0007c", one)).toBe("abc");
    expect(sanitizeUserText("pay‮exe.txt", one)).toBe("payexe.txt");
    expect(sanitizeUserText("a​b﻿c", one)).toBe("abc");
  });
  it("TI-4 one-line fields have no line breaks; multi-line keeps up to one blank line", () => {
    expect(sanitizeUserText("a\n\nb\tc", one)).toBe("a b c");
    expect(sanitizeUserText("a\r\n\r\n\r\n\r\nb", multi)).toBe("a\n\nb");
  });
  it("TI-5 length is cut by characters, never in the middle of an emoji", () => {
    const text = "😀".repeat(100);
    const cut = sanitizeUserText(text, { maxLength: 10 });
    expect(Array.from(cut)).toHaveLength(10);
    expect(cut).toBe("😀".repeat(10));
  });
  it("TI-6 non-strings and empty results give an empty string", () => {
    for (const v of [undefined, null, 5, {}, "", "   ", "<b></b>"]) expect(sanitizeUserText(v, one)).toBe("");
  });
});
