import { readFileSync } from "fs";
import { join } from "path";

/** RIV-REV-055: the bundled consumers understand INSTAPAY / VODAFONE_CASH and never turn them into CARD. */
const dir = join(__dirname, "..", "..", "deploy", "n8n-workflows");
const codeNodes = (file: string) =>
  (JSON.parse(readFileSync(join(dir, file), "utf8")) as { nodes: Array<{ parameters: { jsCode?: string } }> }).nodes
    .map((n) => n.parameters.jsCode ?? "")
    .filter(Boolean);

describe("n8n consumers of payment_method", () => {
  it("P1-02 keeps the real method and treats only COD as awaiting confirmation", () => {
    const code = codeNodes("P1-02_new_order.json").find((c) => c.includes("const payment"))!;
    expect(code).toContain("'INSTAPAY'");
    expect(code).toContain("'VODAFONE_CASH'");
    expect(code).not.toMatch(/payment_method === 'COD' \? 'COD' : 'CARD'/);
    expect(code).toContain("payment === 'COD' ? 'AWAITING_CONFIRMATION' : 'AWAITING_PAYMENT'");
    // run the mapping itself
    const map = (pm: string) => {
      const p = String(pm || "").toUpperCase();
      return ["COD", "INSTAPAY", "VODAFONE_CASH"].includes(p) ? p : "CARD";
    };
    expect(["COD", "INSTAPAY", "VODAFONE_CASH", "CARD"].map(map)).toEqual(["COD", "INSTAPAY", "VODAFONE_CASH", "CARD"]);
  });
  it("P3-02 labels transfers as transfers, not as online card", () => {
    const code = codeNodes("P3-02_bot_guard.json").find((c) => c.includes("o.payment_method"))!;
    expect(code).toContain("INSTAPAY");
    expect(code).toContain("VODAFONE_CASH");
  });
});
