import { readFileSync } from "fs";
import { join } from "path";

/** RIV-REV-041/042/043: the n8n workflows that read the paged agent feeds must follow next_cursor to the last page. */
const dir = join(__dirname, "..", "..", "deploy", "n8n-workflows");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...a: string[]
) => (...a: unknown[]) => Promise<unknown>;

function codeOf(file: string, marker: string): string {
  const wf = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
    nodes: Array<{ parameters: { jsCode?: string } }>;
  };
  const node = wf.nodes.find((n) => n.parameters.jsCode?.includes(marker));
  if (!node?.parameters.jsCode) throw new Error(`${file}: no code node with ${marker}`);
  return node.parameters.jsCode;
}

type Page = { statusCode?: number; body?: unknown } | Record<string, unknown> | "boom";
/** The workflows no longer hold the agent token: every backend call goes to the in-n8n gateway (P0-01), which adds the credential.
 *  The fake below plays that gateway: it answers {statusCode, body} like the real one and records what the Code node sent. */
function runner(code: string, pages: Page[]) {
  let i = 0;
  const seen: Array<Record<string, unknown> | undefined> = [];
  const sent: Array<Record<string, unknown>> = [];
  const ctx = {
    helpers: {
      httpRequest: async (o: {
        url: string;
        body: { target: string; method: string; path: string; qs?: Record<string, unknown> };
      }) => {
        expect(o.url).toBe("http://127.0.0.1:5678/webhook/rive-gw");
        sent.push(o.body);
        seen.push(o.body.qs ?? { url: o.body.path });
        const p = pages[i++];
        if (p === "boom" || p === undefined) throw new Error("network");
        return "statusCode" in p ? p : { statusCode: 200, body: p };
      },
    },
  };
  const fn = new AsyncFunction("$env", "$input", "$getWorkflowStaticData", "$", code);
  return {
    seen,
    sent,
    run: () =>
      fn.call(
        ctx,
        { RIVE_API_URL: "http://x", AGENT_SERVICE_TOKEN: "t".repeat(40) },
        { all: () => [], first: () => ({ json: {} }) },
        () => ({}),
        () => ({ isExecuted: false }),
      ) as Promise<Array<{ json: Record<string, unknown> }>>,
  };
}

describe("n8n feed consumers follow the cursor", () => {
  it("P1-07 reconciliation reads every payments page and reports completeness", async () => {
    const code = codeOf("P1-07_nightly_reconciliation.json", "'/payments'");
    const page = (n: number, more: boolean, c: string | null) => ({
      data: Array.from({ length: n }, () => ({})),
      has_more: more,
      next_cursor: c,
    });
    const r = runner(code, [page(500, true, "c1"), page(500, true, "c2"), page(7, false, null)]);
    const [out] = await r.run();
    expect((out.json.data as unknown[]).length).toBe(1007);
    expect(out.json.complete).toBe(true);
    expect(r.seen.map((q) => q?.cursor)).toEqual([undefined, "c1", "c2"]);
    // goes to the gateway, never with a token of its own
    expect(r.sent.every((b) => b.target === "rive" && b.method === "GET" && b.path === "/payments")).toBe(true);
    expect(JSON.stringify(r.sent)).not.toMatch(/Bearer|Authorization/i);
  });

  it("P1-07: a failed page yields data:null (the matcher then raises WORKFLOW_FAILED), never a silent partial list", async () => {
    const r = runner(codeOf("P1-07_nightly_reconciliation.json", "'/payments'"), [
      { data: [], has_more: true, next_cursor: "c1" },
      "boom",
    ]);
    const [out] = await r.run();
    expect(out.json.data).toBeNull();
  });

  it("P2-05 finds a sold-out variant that is only on page 2 of the catalogue", async () => {
    const code = codeOf("P2-05_supplier_availability.json", "riveAll");
    const prod = (sku: string, stock: number) => ({
      name: `P${sku}`,
      status: "ACTIVE",
      variants: [{ sku, stock, available: true }],
    });
    const ok = (data: unknown[], more: boolean, c: string | null) => ({
      statusCode: 200,
      body: { data, has_more: more, next_cursor: c },
    });
    const out = await runner(code, [ok([prod("AAA", 5)], true, "c1"), ok([prod("BBB-SOLDOUT", 0)], false, null)]).run();
    expect(JSON.stringify(out)).toContain("BBB-SOLDOUT");
  });

  it("P2-05: a failing second page raises the 'could not read' alert instead of reporting from page 1 only", async () => {
    const code = codeOf("P2-05_supplier_availability.json", "riveAll");
    const out = await runner(code, [
      {
        statusCode: 200,
        body: { data: [], has_more: true, next_cursor: "c1" },
      },
      { statusCode: 500, body: {} },
    ]).run();
    expect(out[0].json.alert_code).toBe("HOLD_SUPPLIER_UNAVAILABLE");
  });

  it("P2-15 reads every PENDING page and throws (visible failed execution) when a page fails", async () => {
    const code = codeOf("P2-15_cod_confirmation.json", "'/orders'");
    const page = (n: number, more: boolean, c: string | null) => ({
      data: Array.from({ length: n }, () => ({})),
      has_more: more,
      next_cursor: c,
    });
    const ok = runner(code, [page(200, true, "c1"), page(5, false, null)]);
    const [out] = await ok.run();
    expect((out.json.data as unknown[]).length).toBe(205);
    expect(ok.seen.map((q) => q?.status)).toEqual(["PENDING", "PENDING"]);
    await expect(runner(code, [page(200, true, "c1"), "boom"]).run()).rejects.toThrow();
  });

  it.each([
    "P2-14_supplier_purchase_orders.json",
    "P4-02_products_pricing.json",
    "P4-03_per_item_profit.json",
    "P1-09_weekly_monthly_reports.json",
    "P1-10_finance_ads.json",
  ])("%s parses and no longer reads a feed's first page only", (file) => {
    const marker = file.startsWith("P1-09") || file.startsWith("P1-10") ? "'/orders'" : "riveAll";
    const code = codeOf(file, marker);
    expect(() => new AsyncFunction("$env", "$input", "$getWorkflowStaticData", "$", code)).not.toThrow();
    expect(code).toMatch(/next_cursor/);
    expect(code).not.toMatch(/length >= 200/);
  });
});
