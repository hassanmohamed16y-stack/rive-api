import { readFileSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "..", "..");
const wf = JSON.parse(readFileSync(join(ROOT, "deploy/n8n-workflows/P2-02_shipping_tracking.json"), "utf8"));
const code: string = wf.nodes.find((n: any) => n.name === "معالجة تحديث Bosta").parameters.jsCode;
const sticky: string = wf.nodes.find((n: any) => n.type === "n8n-nodes-base.stickyNote").parameters.content;
const readme = readFileSync(join(ROOT, "deploy/n8n-workflows/README.md"), "utf8");

describe("P3-5-S3-018 Bosta webhook secret + cross-run dedupe", () => {
  it("P3-5-S3-018a: the secret is never read from the query string", () => {
    expect(code).not.toMatch(/q\.secret|query\.secret|req\.query/);
  });
  it("P3-5-S3-018b: the secret comes from a header only, checked by the Webhook node's Header Auth credential (the Code node never holds it)", () => {
    const hook = wf.nodes.find((n: any) => n.type === "n8n-nodes-base.webhook");
    expect(hook.parameters.authentication).toBe("headerAuth");
    expect(hook.credentials?.httpHeaderAuth?.id).toBe("rivBostaHook1");
    expect(code).not.toMatch(/BOSTA_WEBHOOK_SECRET|x-bosta-secret|secret\b.*\$env/);
  });
  it("P3-5-S3-018c: docs and sticky note no longer tell the owner to put the secret in the URL", () => {
    expect(sticky).not.toMatch(/\?secret=/);
    expect(readme).not.toMatch(/bosta-events\?secret=/);
  });
  it("P3-5-S3-018d: dedupe of delivered/returned alerts persists across runs (static data)", () => {
    expect(code).toMatch(/\$getWorkflowStaticData\('global'\)/);
    expect(code).toMatch(/sd\.handled/);
    // the dedupe check must come before the state-46 alert
    expect(code.indexOf("sd.handled")).toBeLessThan(code.indexOf("'BOSTA_RETURNED'"));
  });
});
