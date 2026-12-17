// eslint-disable-next-line @typescript-eslint/no-require-imports
const { review, methodBody, audits } = require("../../scripts/audit-coverage.cjs");
import * as fs from "node:fs";
import * as path from "node:path";

describe("B6 admin audit trail coverage", () => {
  const exempt: Record<string, string> = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../../scripts/audit-coverage.exempt.json"), "utf8"),
  );
  const rows = review(path.join(__dirname, ".."));

  it("AC-1: every mutating route is audited or has a written reason in audit-coverage.exempt.json", () => {
    const missing = rows
      .filter(
        (r: { audited: boolean; controller: string; handler: string }) =>
          !r.audited && !exempt[`${r.controller}:${r.handler}`],
      )
      .map((r: { controller: string; route: string }) => `${r.controller} ${r.route}`);
    expect(missing).toEqual([]);
  });

  it("AC-2: the exemption list has no stale entries and no unreviewed placeholders", () => {
    const live = new Set(
      rows
        .filter((r: { audited: boolean }) => !r.audited)
        .map((r: { controller: string; handler: string }) => `${r.controller}:${r.handler}`),
    );
    expect(Object.keys(exempt).filter((k) => !live.has(k))).toEqual([]);
    expect(Object.values(exempt).filter((v) => !v || v === "REVIEW")).toEqual([]);
  });

  it("AC-3: the sensitive routes are really seen as audited (refunds, card settlement, exports, role changes)", () => {
    const audited = (re: RegExp) =>
      rows.filter((r: { controller: string; handler: string; audited: boolean }) =>
        re.test(`${r.controller}:${r.handler}`),
      );
    for (const re of [
      /refundOrder/,
      /settleCardPayment/,
      /resolveRefund/,
      /exportCustomers/,
      /exportOrders/,
      /roles\.controller/,
    ]) {
      const hit = audited(re);
      expect(hit.length).toBeGreaterThan(0);
      expect(hit.every((r: { audited: boolean }) => r.audited)).toBe(true);
    }
  });

  it("AC-4: the helper finds an audit call in a method and in a same-file helper", () => {
    const src = `class A {\n  async a() {\n    return this.b();\n  }\n  private async b() {\n    await this.auditLogService.record({});\n  }\n  async c() {\n    return 1;\n  }\n}`;
    expect(audits(src, methodBody(src, "a"))).toBe(true);
    expect(audits(src, methodBody(src, "c"))).toBe(false);
  });
});
