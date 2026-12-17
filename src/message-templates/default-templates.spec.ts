import { readFileSync } from "fs";
import { join } from "path";
import { DEFAULT_MESSAGE_TEMPLATES, NOTIFICATION_VARIABLES } from "../../prisma/message-templates";

const SRC = join(__dirname, "..");
const placeholders = (t: string) => [...t.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]);
const render = (t: string, vars: Record<string, string>) =>
  t.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ""));

describe("B2 default Arabic message templates", () => {
  it("MT-1 the keys are exactly the ones the code renders, and each uses only the variables the code passes", () => {
    const code = [
      readFileSync(join(SRC, "notifications", "notifications.service.ts"), "utf8"),
      readFileSync(join(SRC, "notifications", "outbox", "notification-outbox.service.ts"), "utf8"),
    ].join("\n");
    const calls = [...code.matchAll(/renderTemplate\(\s*"(\w+)"\s*,\s*\{([^}]*)\}/g)];
    const passed = new Map<string, Set<string>>();
    for (const [, key, body] of calls) {
      const set = passed.get(key) ?? new Set<string>();
      for (const part of body
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean))
        set.add(part.split(":")[0].trim());
      passed.set(key, set);
    }
    expect([...passed.keys()].sort()).toEqual(Object.keys(NOTIFICATION_VARIABLES).sort());
    for (const [key, vars] of passed) expect([...vars].sort()).toEqual([...NOTIFICATION_VARIABLES[key]].sort());
    expect(DEFAULT_MESSAGE_TEMPLATES.map((t) => t.key).sort()).toEqual(Object.keys(NOTIFICATION_VARIABLES).sort());
  });

  it.each(DEFAULT_MESSAGE_TEMPLATES.map((t) => [t.key, t] as const))(
    "MT-2 %s: only known placeholders, Arabic and English use the same ones",
    (key, t) => {
      const allowed = new Set(NOTIFICATION_VARIABLES[key]);
      for (const p of [...placeholders(t.bodyAr), ...placeholders(t.bodyEn ?? "")]) expect(allowed.has(p)).toBe(true);
      expect(new Set(placeholders(t.bodyAr))).toEqual(new Set(placeholders(t.bodyEn ?? "")));
      expect(t.bodyAr).toMatch(/[؀-ۿ]/);
    },
  );

  it.each(DEFAULT_MESSAGE_TEMPLATES.map((t) => [t.key, t] as const))(
    "MT-3 %s: reads correctly when the OPTIONAL values are empty and stays short",
    (key, t) => {
      for (const body of [t.bodyAr, t.bodyEn ?? ""]) {
        // customerName and trackingInfo can be empty on a real order; the order number, total and link are always there.
        const empty = render(body, {
          orderNumber: "RIV-1",
          totalAmount: "100.00",
          trackingLink: "https://shop.example.test/track",
          variantSku: "SKU-1",
          stock: "2",
        });
        expect(empty).not.toMatch(/ {2,}/); // no double spaces left by a missing value
        expect(empty).not.toMatch(/\s[،,.:](?=\s|$)/); // no dangling punctuation after a missing value
        expect(empty.trim()).toBe(empty);
        const full = render(body, {
          orderNumber: "RIV-1",
          totalAmount: "100.00",
          customerName: "Mona",
          trackingLink: "https://shop.example.test/track",
          trackingInfo: "x",
          variantSku: "SKU-1",
          stock: "2",
        });
        expect(full.length).toBeLessThanOrEqual(600);
        expect(full).not.toMatch(/\{\{|\}\}/);
      }
    },
  );

  it("MT-4 no emoji, no hard-coded phone number or URL, no promise of a date or a refund term", () => {
    for (const t of DEFAULT_MESSAGE_TEMPLATES) {
      for (const body of [t.bodyAr, t.bodyEn ?? ""]) {
        expect(body).not.toMatch(/\p{Extended_Pictographic}/u);
        expect(body).not.toMatch(/https?:\/\/|\+?\d{9,}/);
        expect(body).not.toMatch(/خلال \d|within \d|refund|استرجاع|استرداد/i);
      }
    }
  });

  it("MT-5 the seed only creates a missing template (an edited one is never overwritten)", () => {
    const seed = readFileSync(join(SRC, "..", "prisma", "seed-logic.ts"), "utf8");
    const block = seed.slice(seed.indexOf("for (const tpl of DEFAULT_MESSAGE_TEMPLATES)"));
    expect(block).toMatch(/update:\s*\{\}/);
    expect(block.slice(0, 600)).not.toMatch(/update:\s*\{\s*\w/);
  });
});
