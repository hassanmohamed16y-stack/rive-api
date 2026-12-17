import { readFileSync } from "fs";
import { join } from "path";

/**
 * P4-NEW-11: the n8n daily (P1-06) and weekly/monthly (P1-09) reports use the SAME revenue definition as the backend
 * (src/common/utils/financial-policy.ts): paid, active (not cancelled / expired / refunded), minus confirmed refunds.
 * The workflows' own code nodes are executed here with the 8-order scenario of p4.db-revenue-reports (right answer: 850).
 */
const dir = join(__dirname, "..", "..", "deploy", "n8n-workflows");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...a: string[]
) => (...a: unknown[]) => Promise<unknown>;

function codeOf(file: string, name: string): string {
  const wf = JSON.parse(readFileSync(join(dir, file), "utf8")) as {
    nodes: Array<{ name: string; parameters: { jsCode?: string } }>;
  };
  const code = wf.nodes.find((n) => n.name === name)?.parameters.jsCode;
  if (!code) throw new Error(`${file}: no code node ${name}`);
  return code;
}

type Row = Record<string, unknown>;

describe("P4-NEW-11 n8n reports follow the one revenue definition", () => {
  const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const agentOrder = (
    id: string,
    method: string,
    status: string,
    payment: string,
    total: number,
    refunded = 0,
  ): Row => ({
    order_id: id,
    created_at: day(2),
    payment_method: method,
    status,
    payment_status: payment,
    total_piasters: total * 100,
    refunded_piasters: refunded * 100,
    lines: [],
  });

  it("P1-09 weekly report: revenue is 850 for the 8-order scenario", async () => {
    const orders = [
      agentOrder("A", "COD", "DELIVERED", "PAID", 100),
      agentOrder("B", "COD", "SHIPPED", "PENDING", 200),
      agentOrder("C", "ONLINE", "PAID", "PAID", 300),
      agentOrder("D", "ONLINE", "CANCELLED", "PAID", 400),
      agentOrder("E", "ONLINE", "DELIVERED", "PAID", 500, 50),
      agentOrder("F", "ONLINE", "REFUNDED", "REFUNDED", 600, 600),
      agentOrder("G", "INSTAPAY", "PENDING", "PENDING", 700),
      agentOrder("H", "COD", "EXPIRED", "PENDING", 800),
    ];
    const fn = new AsyncFunction(
      "$env",
      "$input",
      "$getWorkflowStaticData",
      "$",
      codeOf("P1-09_weekly_monthly_reports.json", "قراءة الطلبات وبناء التقرير"),
    );
    const ctx = {
      helpers: {
        httpRequest: async () => ({ statusCode: 200, body: { data: orders, has_more: false, next_cursor: null } }),
      },
    };
    const [out] = (await fn.call(
      ctx,
      { RIVE_API_URL: "http://x", AGENT_SERVICE_TOKEN: "t".repeat(40) },
      { all: () => [], first: () => ({ json: {} }) },
      () => ({}),
      () => ({ isExecuted: false }),
    )) as Array<{ json: { revenue_piasters: number; text: string } }>;
    expect(out.json.revenue_piasters).toBe(85_000);
  });

  it("P1-06 daily report: its own self-check passes with a partial refund and unpaid orders in the sample", async () => {
    const wf = JSON.parse(readFileSync(join(dir, "P1-06_daily_report.json"), "utf8")) as {
      nodes: Array<{ name: string; parameters: { jsCode?: string } }>;
    };
    const run = async (name: string, items: Row[]) =>
      (await new AsyncFunction("$input", "$env", "$", wf.nodes.find((n) => n.name === name)!.parameters.jsCode!)(
        { all: () => items.map((json) => ({ json })) },
        {},
        () => ({}),
      )) as Array<{ json: Row }>;
    let items = (await run("بيانات تجريبية", [{}])).map((x) => ({
      ...x.json,
      report_date: "2026-09-19",
      yesterday_date: "2026-09-18",
      test_mode: true,
    }));
    for (const step of ["تجميع أرقام اليوم وامبارح", "المقارنة بامبارح", "بناء نص التقرير"]) {
      items = (await run(step, items)).map((x) => x.json) as typeof items;
    }
    const [summary] = await run("ملخص وفحص ذاتي", items);
    expect(summary.json.self_test).toBe("PASS");
    expect(
      (items[0] as unknown as { today: { revenue: number; cod: number; cod_pending: number } }).today,
    ).toMatchObject({
      revenue: 280,
      cod: 0,
      cod_pending: 70,
    });
  });
});
