import { readFileSync } from "fs";
import { join } from "path";

/**
 * A4: P1-01 de-duplicates events permanently (a data table `rive_events`), not only inside one run.
 * The Code nodes run locally with fake inputs; nothing is activated.
 */
const FILE = join(__dirname, "..", "..", "deploy", "n8n-workflows", "P1-01_webhook_inbox.json");
const wf = JSON.parse(readFileSync(FILE, "utf8"));
const node = (name: string) => {
  const n = wf.nodes.find((x: any) => x.name === name);
  if (!n) throw new Error(`node ${name} missing`);
  return n;
};
const DEDUP = "منع التكرار";
const INCOMING = "توحيد الحدث ومفتاح التكرار";

function dedup(incoming: any[], tableRows: any[]) {
  const fn = new Function("$input", "$", node(DEDUP).parameters.jsCode as string);
  const out = fn({ all: () => tableRows.map((json) => ({ json })) }, (name: string) => {
    if (name !== INCOMING) throw new Error(`unexpected node ${name}`);
    return { all: () => incoming.map((json) => ({ json })) };
  }) as Array<{ json: any }>;
  return out.map((o) => o.json);
}
const ev = (id: string, extra: any = {}) => ({
  source: "rive-backend",
  signature_ok: true,
  dedup_key: `rive-backend:${id}:order.created`,
  ...extra,
});

describe("A4: P1-01 permanent de-duplication", () => {
  it("D-1 a key already stored in rive_events is a DUPLICATE (survives a restart: the table is the memory)", () => {
    const [r] = dedup([ev("e1")], [{ dedup_key: "rive-backend:e1:order.created", id: 1 }]);
    expect(r.status).toBe("DUPLICATE");
    expect(r.duplicate_of_stored).toBe(true);
  });

  it("D-2 an unseen key is NEW, and the same key twice in one run is NEW then DUPLICATE", () => {
    const out = dedup([ev("e2"), ev("e2"), ev("e3")], [{ dedup_key: "rive-backend:other:x" }]);
    expect(out.map((o) => o.status)).toEqual(["NEW", "DUPLICATE", "NEW"]);
  });

  it("D-3 an empty table (n8n emits one empty row) and malformed rows never break or mark anything", () => {
    expect(dedup([ev("e4")], [{}]).map((o) => o.status)).toEqual(["NEW"]);
    expect(dedup([ev("e4")], [{ dedup_key: null }, { dedup_key: 5 }, { dedup_key: "" }]).map((o) => o.status)).toEqual([
      "NEW",
    ]);
  });

  it("D-4 a bad signature stays REJECTED_SIGNATURE even when the key is stored (the signature is judged first)", () => {
    const [r] = dedup([ev("e5", { signature_ok: false })], [{ dedup_key: "rive-backend:e5:order.created" }]);
    expect(r.status).toBe("REJECTED_SIGNATURE");
  });

  it("D-5 test events never consult the table (the manual self-test stays repeatable)", () => {
    const [r] = dedup([ev("e6", { test_mode: true })], [{ dedup_key: "rive-backend:e6:order.created" }]);
    expect(r.status).toBe("NEW");
  });

  it("D-6 wiring: read table -> decide -> NEW real events are stored in rive_events, then routed; test events skip storage", () => {
    const c = wf.connections;
    const to = (n: string, i = 0) => c[n].main[i].map((t: any) => t.node);
    expect(to(INCOMING)).toEqual(["قراءة سجل الأحداث (rive_events)"]);
    expect(to("قراءة سجل الأحداث (rive_events)")).toEqual([DEDUP]);
    expect(to("حدث جديد؟")).toEqual(["حدث حقيقي (مش تجريبي)؟"]);
    expect(to("حدث حقيقي (مش تجريبي)؟", 0)).toEqual(["تخزين الحدث (rive_events)"]);
    expect(to("حدث حقيقي (مش تجريبي)؟", 1)).toEqual(["توجيه حسب نوع الحدث"]);
    expect(to("تخزين الحدث (rive_events)")).toEqual(["إعادة قراءة السجل (الأسبق يكسب)"]);
    expect(to("إعادة قراءة السجل (الأسبق يكسب)")).toEqual(["استرجاع الحدث بعد التخزين"]);
    expect(to("استرجاع الحدث بعد التخزين")).toEqual(["توجيه حسب نوع الحدث"]);
    const store = node("تخزين الحدث (rive_events)");
    expect(store.type).toBe("n8n-nodes-base.dataTable");
    expect(store.parameters.operation).toBe("insert");
    expect(store.parameters.dataTableId.value).toBe("rive_events");
    expect(Object.keys(store.parameters.columns.value)).toEqual(["dedup_key", "event_type", "received_at"]);
    expect(node("قراءة سجل الأحداث (rive_events)").alwaysOutputData).toBe(true);
    expect(wf.nodes.some((n: any) => n.name.includes("[معطّل] تخزين الحدث الخام"))).toBe(false);
  });

  it("D-7 after storing, the router gets the original events (with body), test events excluded; the earliest stored row wins a simultaneous double delivery", () => {
    const original = [
      { dedup_key: "k1", body: { type: "order.created" }, test_mode: false },
      { dedup_key: "k2", body: { type: "x" }, test_mode: true },
      { dedup_key: "k3", body: { type: "order.created" }, test_mode: false },
      { dedup_key: "k4", body: { type: "no-info" }, test_mode: false },
    ];
    const inserted = [{ id: 10 }, { id: 12 }, {}];
    // k1: ours is id 10 and the only row; k3: ours is id 12 but another delivery stored id 11 first; k4: no id back -> let it through
    const table = [
      { id: 10, dedup_key: "k1" },
      { id: 11, dedup_key: "k3" },
      { id: 12, dedup_key: "k3" },
    ];
    const fn = new Function("$input", "$", node("استرجاع الحدث بعد التخزين").parameters.jsCode as string);
    const out = fn({ all: () => table.map((json) => ({ json })) }, (name: string) => {
      const data = name === "حدث جديد؟" ? original : name === "تخزين الحدث (rive_events)" ? inserted : null;
      if (!data) throw new Error(`unexpected node ${name}`);
      return { all: () => data.map((json) => ({ json })) };
    }) as Array<{ json: any }>;
    expect(out.map((o) => o.json.dedup_key)).toEqual(["k1", "k4"]);
    expect(out[0].json.body.type).toBe("order.created");
  });

  it("D-8 P1-01 is still inactive in the repository", () => {
    expect(wf.active).toBe(false);
  });
});
