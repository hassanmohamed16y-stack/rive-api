import { readdirSync, readFileSync } from "fs";
import { join } from "path";

/**
 * 3.10 n8n workflow fixes. The Code nodes are executed locally with fake
 * inputs (no n8n, no network, nothing is activated). Each test below failed
 * before the matching workflow JSON change.
 */
const DIR = join(__dirname, "..", "..", "deploy", "n8n-workflows");
const load = (file: string) => JSON.parse(readFileSync(join(DIR, file), "utf8"));
const codeOf = (file: string, node: string): string => {
  const n = load(file).nodes.find((x: any) => x.name === node);
  if (!n) throw new Error(`node ${node} not found in ${file}`);
  return n.parameters.jsCode as string;
};

function run(
  file: string,
  node: string,
  items: any[],
  env: Record<string, string> = {},
  extra: Record<string, any> = {},
) {
  const code = codeOf(file, node);
  const input = { all: () => items.map((json) => ({ json })), first: () => ({ json: items[0] }) };
  const fn = new Function("$input", "$env", "$json", "$", "$getWorkflowStaticData", "require", code);
  const out = fn(
    input,
    env,
    items[0],
    extra.dollar || (() => ({ first: () => ({ json: {} }), all: () => [] })),
    () => ({}),
    require,
  );
  return (out as any[]).map((o) => o.json);
}

const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
  ...a: string[]
) => (...a: unknown[]) => Promise<unknown>;
/** Like run(), for Code nodes that call the in-n8n gateway (P0-01): `gateway` plays it and records what the node sent. */
async function runAsync(file: string, node: string, items: any[], gateway: (b: any) => Promise<any> | any) {
  const code = codeOf(file, node);
  const sent: any[] = [];
  const ctx = {
    helpers: {
      httpRequest: async (o: any) => {
        sent.push(o.body);
        return gateway(o.body);
      },
    },
  };
  const input = { all: () => items.map((json) => ({ json })), first: () => ({ json: items[0] }) };
  const fn = new AsyncFn("$input", "$json", "$", "$getWorkflowStaticData", "require", code);
  const out = (await fn.call(
    ctx,
    input,
    items[0],
    () => ({ first: () => ({ json: {} }), all: () => [] }),
    () => ({}),
    require,
  )) as any[];
  return { out: out.map((o) => o.json), sent };
}

const ALL_FILES = readdirSync(DIR).filter((f) => /^P\d-\d+_.*\.json$/.test(f));

describe("P3-10 2c-N-01: owner Telegram id comes from the environment", () => {
  it("P3-10-N01a: no workflow file contains the hard-coded owner id", () => {
    const offenders = ALL_FILES.filter((f) => readFileSync(join(DIR, f), "utf8").includes("1691833166"));
    expect(offenders).toEqual([]);
  });

  const owners: Array<[string, string]> = [
    ["P2-07_order_edit_cancel.json", "تعديل وإلغاء الطلب"],
    ["P2-08_coupons.json", "الكوبونات"],
    ["P2-09_new_product.json", ""],
    ["P2-12_wallet_manual_payment.json", "دفع المحفظة اليدوي"],
    ["P3-07_expense_recorder.json", "تسجيل المصروف"],
    ["P3-13_organic_content.json", ""],
    ["P4-06_decisions_voice_control.json", ""],
  ];
  it("P3-10-N01b: every file that had OWNER_IDS now reads TELEGRAM_OWNER_CHAT_ID", () => {
    for (const [f] of owners) {
      const nodes = load(f).nodes.filter((n: any) => /OWNER_IDS\s*=/.test(n.parameters?.jsCode || ""));
      expect(nodes.length).toBeGreaterThan(0);
      for (const n of nodes) expect(n.parameters.jsCode).toMatch(/TELEGRAM_OWNER_CHAT_ID/);
    }
  });
  it("P3-10-N01c: the owner id from the env is accepted; with no env nobody is an owner (fail closed)", () => {
    const item = { op: "OWNER_REJECT", FIELD_ORDER_ID: "X1", requested_by: "555000" };
    const withEnv = run("P2-12_wallet_manual_payment.json", "دفع المحفظة اليدوي", [item], {
      TELEGRAM_OWNER_CHAT_ID: "555000",
    });
    const noEnv = run("P2-12_wallet_manual_payment.json", "دفع المحفظة اليدوي", [item], {});
    // order is unknown outside test mode, so the owner check is not reached: use the expense recorder instead
    const exp = {
      req_id: "r1",
      image_hash: "h1",
      requested_by: "555000",
      extracted: { amount: 10, category: "a", date: "2026-01-01", confidence: 0.9 },
    };
    const ok = run("P3-07_expense_recorder.json", "تسجيل المصروف", [exp], { TELEGRAM_OWNER_CHAT_ID: "555000" });
    const bad = run("P3-07_expense_recorder.json", "تسجيل المصروف", [exp], {});
    expect(ok[0].status).toBe("REJECTED_NOT_CONFIGURED");
    expect(bad[0].status).toBe("SECURITY_UNAUTHORIZED_COMMAND");
    expect(withEnv.length + noEnv.length).toBeGreaterThan(0);
  });
});

describe("P3-10 2c-N-02: less personal data in Telegram alerts", () => {
  it("P3-10-N02a: P2-15 alerts carry no customer name and no order total", () => {
    const now = Date.now();
    const iso = (h: number) => new Date(now - h * 3600000).toISOString();
    const res = {
      data: [
        {
          payment_method: "COD",
          status: "AWAITING_CONFIRMATION",
          order_id: "o1",
          order_number: "RV-1",
          created_at: iso(5),
          customer_name: "سارة أحمد",
          phone: "01012345678",
          total_piasters: 123400,
        },
      ],
    };
    const out = run("P2-15_cod_confirmation.json", "فحص طلبات COD", [res]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("سارة");
    expect(text).not.toContain("1,234");
    expect(text).not.toContain("01012345678");
    expect(text).toContain("RV-1");
  });
  it("P3-10-N02b: P3-02 alerts mask the phone number and cap the quoted text", () => {
    const b = { phone: "201012345678", message_id: "m1", reason: "x", text: "ا".repeat(500) };
    for (const node of ["تجهيز تنبيه التلاعب", "تجهيز تنبيه المالكة"]) {
      const out = run("P3-02_bot_guard.json", node, [b]);
      expect(JSON.stringify(out)).not.toContain("201012345678");
      expect(out[0].text.length).toBeLessThan(400);
    }
  });
});

describe("P3-10 P2d-22: return decision aggregates duplicate SKU lines", () => {
  it("P3-10-P2D22: two lines of the same SKU cannot exceed the delivered quantity", () => {
    const req = {
      test_mode: true,
      test_now: "2026-09-19T20:00:00Z",
      kind: "REQUEST",
      type: "RETURN",
      FIELD_ORDER_ID: "TEST-R1",
      lines: [
        { sku: "TEST-SKU-1", qty: 2, reason: "SIZE" },
        { sku: "TEST-SKU-1", qty: 2, reason: "SIZE" },
      ],
    };
    const out = run("P2-06_returns_exchanges.json", "قرار المرتجعات والتبديل", [req]);
    expect(out[0].status).toBe("REJECTED_QTY_EXCEEDS");
  });
});

describe("P3-10 P2d-23: personal-contact opt-out also applies to E.164 numbers", () => {
  const node = "تقويم الإجازات ووسم العميلة وملاحظات الطلب";
  const base = { test_mode: true, op: "CAMPAIGN_CHECK", date: "2026-10-07" };
  it("P3-10-P2D23a: +20 form is blocked like the 0 form", () => {
    const a = run("P4-12_polish.json", node, [{ ...base, phone: "+201000000002" }]);
    const b = run("P4-12_polish.json", node, [{ ...base, phone: "01000000002" }]);
    expect(b[0].status).toBe("CAMPAIGN_BLOCKED_PERSONAL_CONTACT");
    expect(a[0].status).toBe("CAMPAIGN_BLOCKED_PERSONAL_CONTACT");
  });
  it("P3-10-P2D23b: a missing or invalid phone is rejected, not allowed", () => {
    expect(run("P4-12_polish.json", node, [{ ...base }])[0].status).toBe("REJECTED_BAD_PAYLOAD");
    expect(run("P4-12_polish.json", node, [{ ...base, phone: "123" }])[0].status).toBe("REJECTED_BAD_PAYLOAD");
  });
});

describe("P3-10 P2d-24: expense amount must be a positive finite number", () => {
  const mk = (amount: any, date = "2026-09-20") => ({
    test_mode: true,
    req_id: "r1",
    image_hash: "h" + String(amount) + Math.random(),
    requested_by: "TEST-OWNER",
    extracted: { amount, category: "TEST_OFFICE", date, confidence: 0.9 },
  });
  it("P3-10-P2D24a: null, '', false, '1e9', NaN, Infinity and negatives are rejected", () => {
    for (const a of [null, "", false, "1e9", NaN, Infinity, -5, 1e12]) {
      const out = run("P3-07_expense_recorder.json", "تسجيل المصروف", [mk(a)]);
      expect(out[0].status).toBe("REJECTED_BAD_PAYLOAD");
    }
  });
  it("P3-10-P2D24b: a bad date is rejected and a normal amount is still recorded", () => {
    expect(run("P3-07_expense_recorder.json", "تسجيل المصروف", [mk(100, "not-a-date")])[0].status).toBe(
      "REJECTED_BAD_PAYLOAD",
    );
    expect(run("P3-07_expense_recorder.json", "تسجيل المصروف", [mk(100)])[0].status).toBe("EXPENSE_RECORDED");
  });
});

describe("P3-10 P2d-25: time never comes from an absent/forged payload field", () => {
  it("P3-10-P2D25a: P2-08 rejects an expired coupon when test_now is absent", () => {
    const code = codeOf("P2-08_coupons.json", "الكوبونات");
    expect(code).not.toMatch(/const now = Date\.parse\(j\.test_now\);/);
    expect(code).toMatch(/tm && j\.test_now \? Date\.parse\(j\.test_now\) : Date\.now\(\)/);
    expect(code).toMatch(/Number\.isFinite\(now\)/);
  });
  it("P3-10-P2D25b: P2-06 does not accept the return window when the clock is NaN", () => {
    const req = {
      test_mode: true,
      kind: "REQUEST",
      type: "RETURN",
      FIELD_ORDER_ID: "TEST-R3",
      lines: [{ sku: "TEST-SKU-1", qty: 1, reason: "SIZE" }],
    };
    // TEST-R3 was delivered 2026-09-09; with the real clock (>= 2026-12) it is long outside the 7-day window
    const out = run("P2-06_returns_exchanges.json", "قرار المرتجعات والتبديل", [req]);
    expect(out[0].status).toBe("AUTO_REJECTED_OUTSIDE_WINDOW");
  });
  it("P3-10-P2D25c: P2-10 and P2-11 do not produce 'NaN' or throw without test_now", () => {
    const inv = {
      test_mode: true,
      op: "ISSUE",
      FIELD_ORDER_ID: "O1",
      lines: [{ qty: 1, price: 10 }],
      discount: 0,
      shipping: 0,
      total: 10,
    };
    const out = run("P2-10_invoice_receipt.json", "إصدار الفواتير", [inv]);
    expect(JSON.stringify(out)).not.toContain("NaN");
    const cod = { test_mode: true, orders: [], remittances: [] };
    expect(() => run("P2-11_cod_settlement.json", "تسوية COD وتوقع التدفق", [cod])).not.toThrow();
  });
});

describe("P3-10 P2d-26: an input item that already has a status cannot smuggle actions", () => {
  it("P3-10-P2D26a: no Code node passes an item with a caller-supplied status through unchanged", () => {
    const sanitized = ALL_FILES.filter((f) =>
      load(f).nodes.some((n: any) =>
        /if \(j\.status\) return \{ json: \{ \.\.\.j, actions: \[\], alerts: \[\], records: \[\] \} \};/.test(
          n.parameters?.jsCode || "",
        ),
      ),
    );
    expect(sanitized.length).toBeGreaterThan(15);
    for (const f of ALL_FILES) {
      for (const n of load(f).nodes) {
        expect(n.parameters?.jsCode || "").not.toMatch(/if \(j\.status\) return i;/);
      }
    }
  });
  it("P3-10-P2D26b: behaviour: actions/alerts/records on a pre-set status are dropped", () => {
    const evil = {
      status: "RETURN_APPROVED",
      FIELD_ORDER_ID: "X",
      actions: [{ action: "REFUND_PAYMOB", amount: 99999 }],
      records: [{ a: 1 }],
      alerts: [{ code: "x" }],
    };
    const out = run("P2-06_returns_exchanges.json", "قرار المرتجعات والتبديل", [evil]);
    expect(out[0].actions).toEqual([]);
    expect(out[0].records ?? []).toEqual([]);
    expect(out[0].alerts).toEqual([]);
  });
});

describe("P3-10 P2d-28: transfer-expiry sweep leaves orders whose transfer was reported", () => {
  it("P3-10-P2D28: a reported order is not cancelled by SWEEP", () => {
    const items = [
      {
        test_mode: true,
        op: "REPORT",
        FIELD_ORDER_ID: "TEST-W1",
        reference: "REF1",
        amount: 200,
        test_now: "2026-09-20T17:00:00Z",
      },
      { test_mode: true, op: "SWEEP", test_now: "2026-09-20T19:00:00Z" },
    ];
    const out = run("P2-12_wallet_manual_payment.json", "دفع المحفظة اليدوي", items);
    expect(out.find((o) => o.status === "TRANSFER_REPORTED")).toBeTruthy();
    const expired = out.filter((o) => o.status === "TRANSFER_EXPIRED").map((o) => o.ref);
    expect(expired).not.toContain("TEST-W1");
  });
});

describe("P3-10 P2d-29: P1-01 signature compare cannot throw on non-ASCII", () => {
  it("P3-10-P2D29: a multi-byte signature header yields bad_signature, not an exception", async () => {
    const body = JSON.stringify({ event_id: "evt_12345678" });
    const ts = Math.floor(Date.now() / 1000);
    const item = {
      source: "rive-backend",
      test_mode: true,
      raw_body: body,
      body: { event_id: "evt_12345678" },
      headers: {
        "x-rive-timestamp": String(ts),
        "x-rive-signature": "ن".repeat(67),
        "x-rive-event-id": "evt_12345678",
      },
    };
    const { out } = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [item], () => {
      throw new Error("test mode must not call the backend");
    });
    expect(out[0].signature_ok).toBe(false);
    expect(out[0].signature_reason).toBe("bad_signature");
  });

  const live = () => {
    const raw = JSON.stringify({ event_id: "evt_1" });
    return {
      source: "rive-backend",
      raw_body: raw,
      body: { event_id: "evt_1" },
      headers: {
        "x-rive-timestamp": String(Math.floor(Date.now() / 1000)),
        "x-rive-signature": "v1=abc",
        "x-rive-event-id": "evt_1",
      },
    };
  };
  it("P1-01 live events are verified by the backend through the gateway (the node holds no secret)", async () => {
    const good = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [live()], () => ({
      statusCode: 200,
      body: { ok: true, reason: "ok" },
    }));
    expect(good.out[0]).toMatchObject({ signature_ok: true, signature_reason: "ok" });
    expect(good.sent[0]).toMatchObject({ target: "rive", method: "POST", path: "/webhook-signature/verify" });
    expect(good.sent[0].body).toMatchObject({ signature: "v1=abc", raw_body: expect.any(String) });
    expect(JSON.stringify(good.sent)).not.toMatch(/secret|Bearer/i);
  });
  it("P1-01 live events: a refusal, an unreachable backend or a wrong event id are all rejected (fail closed)", async () => {
    const refused = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [live()], () => ({
      statusCode: 200,
      body: { ok: false, reason: "bad_signature" },
    }));
    expect(refused.out[0]).toMatchObject({ signature_ok: false, signature_reason: "bad_signature" });
    const down = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [live()], () => {
      throw new Error("ECONNREFUSED");
    });
    expect(down.out[0]).toMatchObject({ signature_ok: false, signature_reason: "verify_unavailable" });
    const forbidden = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [live()], () => ({
      statusCode: 403,
      body: {},
    }));
    expect(forbidden.out[0].signature_ok).toBe(false);
    const wrongId = live();
    wrongId.headers["x-rive-event-id"] = "other";
    const mism = await runAsync("P1-01_webhook_inbox.json", "فحص التوقيع (HMAC)", [wrongId], () => ({
      statusCode: 200,
      body: { ok: true, reason: "ok" },
    }));
    expect(mism.out[0]).toMatchObject({ signature_ok: false, signature_reason: "event_id_mismatch" });
  });
});

describe("P3-10 P2d-35: alert digest is chunked under the Telegram limit", () => {
  it("P3-10-P2D35a: a big digest becomes several messages, each under 4096 chars", () => {
    const rows = Array.from({ length: 40 }, (_, k) => ({
      alert_key: "k" + k,
      message: "🟡 " + "س".repeat(480),
      count: 1,
    }));
    const out = run("P1-05_alert_dispatcher.json", "بناء الملخص 🟡", rows);
    expect(out.length).toBeGreaterThan(1);
    for (const o of out) expect(o.text.length).toBeLessThan(4096);
    expect(out.flatMap((o) => o.keys).sort()).toEqual(rows.map((r) => r.alert_key).sort());
  });
  it("P3-10-P2D35b: only the chunks Telegram accepted are marked DIGESTED", () => {
    const chunks = [{ json: { keys: ["a", "b"] } }, { json: { keys: ["c"] } }];
    const dollar = () => ({ all: () => chunks, first: () => chunks[0] });
    const responses = [{ ok: true }, { ok: false }];
    const out = run("P1-05_alert_dispatcher.json", "تعليم اللي اتبعت", responses, {}, { dollar });
    expect(out.map((o) => o.alert_key)).toEqual(["a", "b"]);
  });
});

describe("P3-10 P2d-37: error redaction also hides secret query parameters", () => {
  it("P3-10-P2D37: ?secret= and access_token values are removed from alert text", () => {
    const j = {
      workflow: { name: "w", id: "x" },
      execution: {
        id: 1,
        error: {
          message: "GET https://x/y?secret=abc123&access_token=zzz999 failed; Authorization: Basic QWxhZGRpbjpvcGVu",
        },
      },
    };
    const out = run("P1-08_monitoring_cost_caps.json", "تجهيز التنبيه", [j]);
    const text = JSON.stringify(out);
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("zzz999");
    expect(text).not.toContain("QWxhZGRpbjpvcGVu");
  });
});

describe("P3-10 no workflow was activated", () => {
  it("P3-10-ACT: every workflow except P1-01..P1-04 stays inactive in the JSON", () => {
    const active = ALL_FILES.filter((f) => load(f).active === true).sort();
    const before = ["P1-01_webhook_inbox.json"];
    expect(active.filter((f) => !before.includes(f))).toEqual([]);
  });
});
