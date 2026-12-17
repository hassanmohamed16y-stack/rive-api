import { readdirSync, readFileSync } from "fs";
import { join } from "path";

const DIR = join(__dirname, "..", "..", "deploy", "n8n-workflows");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { prepare } = require(join(__dirname, "..", "..", "deploy", "n8n", "prepare-workflows.cjs"));
const files = readdirSync(DIR).filter((f) => /^P\d-\d+_.*\.json$/.test(f));
const codeNodes = (file: string) =>
  (JSON.parse(readFileSync(join(DIR, file), "utf8")).nodes as any[]).filter((n) => n.parameters?.jsCode);

describe("A5 (P2d-32, P2d-25): demo/test mode is a deployment choice, not a constant or a payload field", () => {
  it("TG-1 no workflow hard-codes TEST_MODE: true; every switch node reads ALLOW_TEST_MODE", () => {
    const switches = files.flatMap((f) =>
      codeNodes(f)
        .filter((n) => /const FLAGS = \{/.test(n.parameters.jsCode))
        .map((n) => ({ f, code: n.parameters.jsCode as string })),
    );
    expect(switches.length).toBe(30);
    for (const s of switches) {
      expect(s.code).not.toMatch(/TEST_MODE:\s*true/);
      expect(s.code).toContain("TEST_MODE: $env.ALLOW_TEST_MODE === 'true'");
    }
  });

  const flagNodeAfterPrepare = (env: Record<string, string>) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const os = require("os");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs");
    const out = fs.mkdtempSync(join(os.tmpdir(), "n8n-gate-"));
    try {
      prepare(DIR, out, env);
      const wf = JSON.parse(readFileSync(join(out, "P2-08_coupons.json"), "utf8"));
      return wf.nodes.find((n: any) => n.name === "قراءة مفتاح التشغيل").parameters.jsCode as string;
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  };
  const runFlag = (code: string, payload: Record<string, unknown>) => {
    const fn = new Function("$input", code);
    return fn({ all: () => [{ json: payload }] })[0].json;
  };

  it("TG-2 imported with the default settings, the switch is a literal false and the payload cannot turn test mode on", () => {
    const code = flagNodeAfterPrepare({});
    expect(code).not.toContain("$env");
    const out = runFlag(code, { test_mode: true, owner_id: "TEST-OWNER", code: "X" });
    expect(out.test_mode).toBe(false);
  });

  it("TG-3 only an explicit ALLOW_TEST_MODE=true (throwaway n8n) turns it on", () => {
    expect(runFlag(flagNodeAfterPrepare({ ALLOW_TEST_MODE: "true" }), {}).test_mode).toBe(true);
    for (const v of ["", "false", "1", "TRUE", "yes"]) {
      expect(runFlag(flagNodeAfterPrepare({ ALLOW_TEST_MODE: v }), {}).test_mode).toBe(false);
    }
  });

  it("TG-4 the demo runs of a production-configured workflow are refused, not served (REJECTED_NOT_CONFIGURED)", () => {
    // P2-08's own demo input is test-only; with the switch false the processing node must not treat 'TEST-OWNER' as an owner.
    const code = codeNodes("P2-08_coupons.json").find((n) => n.name === "الكوبونات")!.parameters.jsCode as string;
    expect(code).toContain("const tm = j.test_mode === true;");
    const fn = new Function("$input", "$env", "$getWorkflowStaticData", "require", code);
    const items = [
      { code: "BIG", op: "CREATE", type: "PERCENT", value: 90, test_mode: false, owner_id: "TEST-OWNER" },
    ].map((json) => ({ json }));
    const out = fn({ all: () => items }, {}, () => ({}), require).map((o: any) => o.json);
    expect(out[0].status).not.toBe("COUPON_CREATED");
  });

  const clockHelper = (file: string) => {
    const code = codeNodes(file)
      .map((n) => n.parameters.jsCode as string)
      .find((c) => c.includes("const clockOf"))!;
    expect(code).toBeDefined();
    const line = code.split("\n").find((l) => l.startsWith("const clockOf"))!;
    return new Function(`${line}; return clockOf;`)() as (j: Record<string, unknown>) => number;
  };

  it.each([
    "P2-04_inventory_reservation.json",
    "P3-03_shadow_handoff_caps.json",
    "P3-04_chat_ordering.json",
    "P3-12_advanced_support.json",
  ])("TG-5 %s: the clock is the server's; the payload's time counts only in test mode", (file) => {
    const clockOf = clockHelper(file);
    const before = Date.now();
    const t = clockOf({ test_mode: false, at: "2020-01-01T00:00:00Z" });
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
    expect(clockOf({ at: "2020-01-01T00:00:00Z" })).toBeGreaterThanOrEqual(before); // no flag at all
    expect(clockOf({ test_mode: true, at: "2020-01-01T00:00:00Z" })).toBe(Date.parse("2020-01-01T00:00:00Z"));
    // a missing time in test mode falls back to the server clock instead of NaN
    expect(Number.isFinite(clockOf({ test_mode: true }))).toBe(true);
  });

  it("TG-6 no Code node still reads the payload clock directly", () => {
    for (const f of [
      "P2-04_inventory_reservation.json",
      "P3-03_shadow_handoff_caps.json",
      "P3-04_chat_ordering.json",
      "P3-12_advanced_support.json",
    ]) {
      for (const n of codeNodes(f)) expect(n.parameters.jsCode).not.toMatch(/(=|\() ?Date\.parse\(j\.at\)/);
    }
  });
});
