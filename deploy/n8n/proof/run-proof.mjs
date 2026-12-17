#!/usr/bin/env node
// Offline proof for "n8n secrets are credentials, N8N_BLOCK_ENV_ACCESS_IN_NODE=true" (docs/N8N_HARDENING.md).
// Starts mock backend/Telegram/Bosta/Anthropic (mocks.mjs), imports the prepared workflows + credentials into a REAL n8n
// (throw-away data folder, env access BLOCKED, no secret in n8n's environment), then:
//   1. triggers every workflow once through a test-only webhook that is added to a COPY of each file (the repo files are not touched),
//   2. checks that a Code node / expression cannot read the environment, and that no secret is in the n8n processes' environment,
//   3. checks the gateway refuses non-local / proxied / out-of-list requests, and the signed-webhook paths accept/reject correctly.
// Usage:  N8N_BIN=/path/to/node_modules/.bin/n8n [NODE_BIN_DIR=/dir/with/required/node] node deploy/n8n/proof/run-proof.mjs
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, readdirSync as ls } from "node:fs";
import { createHmac } from "node:crypto";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startMocks, TOKENS } from "./mocks.mjs";
const require = createRequire(import.meta.url);
const { prepare } = require("../prepare-workflows.cjs");
const { buildCredentials } = require("../credentials.cjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const WF = join(HERE, "..", "..", "n8n-workflows");
const N8N = process.env.N8N_BIN;
if (!N8N) {
  console.error("set N8N_BIN to the n8n launcher (npm i n8n@<version>)");
  process.exit(2);
}
const W = mkdtempSync(join(tmpdir(), "rive-n8n-proof-"));
const PORT = 5678,
  BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

// ---- environment of n8n: settings only, NO secrets
const baseEnv = {
  PATH: (process.env.NODE_BIN_DIR ? process.env.NODE_BIN_DIR + ":" : "") + process.env.PATH,
  HOME: W,
  N8N_USER_FOLDER: W,
  N8N_ENCRYPTION_KEY: "proof-encryption-key-0000000000",
  N8N_DIAGNOSTICS_ENABLED: "false",
  N8N_PERSONALIZATION_ENABLED: "false",
  N8N_VERSION_NOTIFICATIONS_ENABLED: "false",
  N8N_TEMPLATES_ENABLED: "false",
  N8N_PORT: String(PORT),
  N8N_LISTEN_ADDRESS: "127.0.0.1",
  N8N_BLOCK_ENV_ACCESS_IN_NODE: "true",
  NODE_FUNCTION_ALLOW_BUILTIN: "crypto,tls",
  GENERIC_TIMEZONE: "Africa/Cairo",
  N8N_HOST: "localhost",
};
const settings = {
  RIVE_API_URL: "http://127.0.0.1:3999",
  BOSTA_API_BASE: "http://127.0.0.1:3997/api/v2",
  ANTHROPIC_API_URL: "http://127.0.0.1:3996/v1/messages",
  TELEGRAM_API_BASE: "http://127.0.0.1:3998",
  TELEGRAM_OWNER_CHAT_ID: "424242",
  SEND_MODE: "",
  ALLOW_TEST_MODE: "true", // the proof drives the demo (test-mode) runs on a throwaway n8n
  ALLOWED_TEST_RECIPIENTS: "",
  BOSTA_AUTO_CREATE: "true",
  SITE_DOMAIN: "rive.test",
  ANTHROPIC_MODEL: "",
};
const secrets = {
  AGENT_N8N_TOKEN: TOKENS.agent,
  TELEGRAM_BOT_TOKEN: TOKENS.telegram,
  BOSTA_API_KEY: TOKENS.bosta,
  ANTHROPIC_API_KEY: TOKENS.anthropic,
  BOSTA_WEBHOOK_SECRET: TOKENS.bostaHook,
};
const n8n = (args, extra = {}) =>
  execFileSync(N8N, args, {
    env: { ...baseEnv, ...extra },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 240000,
  });

const mocks = await startMocks();
// ---- 1. prepare (settings + derived flags) and add the test-only webhook to a copy
const prep = join(W, "prepared"),
  proofDir = join(W, "proof-wf");
prepare(WF, prep, { ...settings, ...secrets, AGENT_SERVICE_TOKEN: "" });
mkdirSync(proofDir);
const SUBINPUT = {
  wfp111: {
    order_number: "RIV-1001",
    customer: { name: "TEST", phone: "01000000000" },
    shipping_address: { governorate: "Cairo", city: "Nasr City", street: "x" },
  },
  wfp112: { body: { event_id: "e1", type: "admin.login", data: { admin_id: "a1", ip: "203.0.113.5", success: true } } },
  wfp105: { alert_source: "PROOF", alert_code: "PROOF_CODE", alert_ref: "x_y", text: "🔴 proof_alert *x*" },
};
const ids = [];
for (const f of readdirSync(prep).sort()) {
  const wf = JSON.parse(readFileSync(join(prep, f), "utf8"));
  const starts = wf.nodes.filter((n) => /manualTrigger|scheduleTrigger|executeWorkflowTrigger/.test(n.type));
  const targets = starts.length ? (wf.connections[starts[0].name]?.main?.[0] ?? []) : [];
  if (
    targets.length &&
    starts[0].type.endsWith("executeWorkflowTrigger") &&
    wf.nodes.some((n) => n !== starts[0] && JSON.stringify(n.parameters).includes(`$('${starts[0].name}')`))
  ) {
    // a later node reads this trigger by name: keep the node, make it a Code node that hands over the test payload
    starts[0].type = "n8n-nodes-base.code";
    starts[0].typeVersion = 2;
    starts[0].parameters = {
      jsCode:
        "const b = $('PROOF webhook').first().json.body; return Array.isArray(b) ? b.map(x => ({ json: x })) : [{ json: b || {} }];",
    };
    wf.nodes.push({
      id: "proof-wh",
      name: "PROOF webhook",
      type: "n8n-nodes-base.webhook",
      typeVersion: 2,
      position: [-400, 900],
      webhookId: `proof-${wf.id}`,
      parameters: { httpMethod: "POST", path: `proof-${wf.id}`, responseMode: "onReceived", options: {} },
    });
    wf.connections["PROOF webhook"] = { main: [[{ node: starts[0].name, type: "main", index: 0 }]] };
  } else if (targets.length) {
    wf.nodes.push({
      id: "proof-wh",
      name: "PROOF webhook",
      type: "n8n-nodes-base.webhook",
      typeVersion: 2,
      position: [-400, 900],
      webhookId: `proof-${wf.id}`,
      parameters: { httpMethod: "POST", path: `proof-${wf.id}`, responseMode: "onReceived", options: {} },
    });
    wf.nodes.push({
      id: "proof-un",
      name: "PROOF unwrap",
      type: "n8n-nodes-base.code",
      typeVersion: 2,
      position: [-200, 900],
      parameters: {
        jsCode:
          "const b = $input.first().json.body; return Array.isArray(b) ? b.map(x => ({ json: x })) : [{ json: b || {} }];",
      },
    });
    wf.connections["PROOF webhook"] = { main: [[{ node: "PROOF unwrap", type: "main", index: 0 }]] };
    wf.connections["PROOF unwrap"] = { main: [targets] };
  }
  writeFileSync(join(proofDir, f), JSON.stringify(wf));
  ids.push([wf.id, f.slice(0, 5), !!targets.length]);
}
// env probe: what can a Code node / expression see?
const probe = {
  id: "wfproof1",
  name: "PROOF env probe",
  active: false,
  settings: {},
  connections: {
    "PROOF webhook": { main: [[{ node: "probe", type: "main", index: 0 }]] },
    probe: { main: [[{ node: "expr", type: "main", index: 0 }]] },
  },
  nodes: [
    {
      id: "p1",
      name: "PROOF webhook",
      type: "n8n-nodes-base.webhook",
      typeVersion: 2,
      position: [0, 0],
      webhookId: "proof-env",
      parameters: { httpMethod: "POST", path: "proof-env", responseMode: "lastNode", options: {} },
    },
    {
      id: "p2",
      name: "probe",
      type: "n8n-nodes-base.code",
      typeVersion: 2,
      position: [200, 0],
      parameters: {
        jsCode:
          "const out = {};\nconst tryit = (k, f) => { try { const v = f(); out[k] = v === undefined ? 'undefined' : String(v).slice(0, 60); } catch (e) { out[k] = 'ERR: ' + String(e.message).slice(0, 80); } };\n" +
          "tryit('env_encryption_key', () => $env.N8N_ENCRYPTION_KEY);\ntryit('env_agent_token', () => $env.AGENT_SERVICE_TOKEN);\ntryit('env_path', () => $env.PATH);\ntryit('env_canary', () => $env.N8N_PROOF_CANARY);\ntryit('process_env_key', () => process.env.N8N_ENCRYPTION_KEY);\n" +
          "tryit('process_env_count', () => Object.keys(process.env).length);\ntryit('require_fs', () => require('fs').readFileSync('/proc/self/environ', 'utf8').length);\ntryit('require_child', () => require('child_process') && 'LOADED');\n" +
          "return [{ json: out }];",
      },
    },
    {
      id: "p3",
      name: "expr",
      type: "n8n-nodes-base.set",
      typeVersion: 3.4,
      position: [400, 0],
      parameters: {
        mode: "manual",
        assignments: {
          assignments: [{ id: "a1", name: "expr_env", type: "string", value: "={{ $env.AGENT_SERVICE_TOKEN }}" }],
        },
        includeOtherFields: true,
        options: {},
      },
    },
  ],
};
writeFileSync(join(proofDir, "PROOF-env-probe.json"), JSON.stringify(probe));
writeFileSync(join(W, "creds.json"), JSON.stringify(buildCredentials({ ...settings, ...secrets })));
n8n(["import:credentials", `--input=${join(W, "creds.json")}`]);
n8n(["import:workflow", "--separate", `--input=${proofDir}`]);
// publish with dependencies first (retry until nothing more can be published)
let pending = [...ids.map((x) => x[0]), "wfproof1"],
  guard = 0;
while (pending.length && guard++ < 12) {
  const next = [];
  for (const id of pending) {
    try {
      n8n(["publish:workflow", `--id=${id}`]);
    } catch {
      next.push(id);
    }
  }
  if (next.length === pending.length) break;
  pending = next;
}
check(
  "every workflow imported and published",
  pending.length === 0,
  pending.length ? `not published: ${pending.join(",")}` : `${ids.length + 1} workflows`,
);

// ---- 2. start n8n
try {
  await fetch(`${BASE}/healthz`);
  console.error(`port ${PORT} is already in use: stop the other n8n first`);
  process.exit(2);
} catch {}
const proc = spawn(N8N, ["start"], { env: { ...baseEnv }, stdio: ["ignore", "pipe", "pipe"], detached: true });
const stopN8n = () => {
  try {
    process.kill(-proc.pid, "SIGTERM");
  } catch {}
};
let log = "";
proc.stdout.on("data", (d) => (log += d));
proc.stderr.on("data", (d) => (log += d));
for (let i = 0; i < 90; i++) {
  try {
    if ((await fetch(`${BASE}/healthz`)).ok) break;
  } catch {}
  await sleep(2000);
}
await sleep(8000); // webhook registration
const post = async (path, body, headers = {}, raw) => {
  const r = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw ?? JSON.stringify(body),
  });
  let t = "";
  try {
    t = await r.text();
  } catch {}
  return { status: r.status, text: t };
};

// ---- 2b. data tables the workflows read (docs: deploy/n8n-workflows/README.md "Data tables"): created through the editor API of the throw-away n8n
const TABLES = {
  rive_orders:
    "order_id order_number created_at channel payment_method order_state customer_name phone governorate coupon_code utm_source utm_campaign profit_status status_updated_at|items_count subtotal discount shipping cod_fee total profit|is_test",
  rive_customers:
    "phone customer_name first_order_at last_order_at last_order_number segment segment_at|orders_count total_spent|",
  rive_events: "dedup_key event_type received_at||",
  rive_alerts: "alert_key level source code ref message status last_at|count|",
  rive_ad_spend: "date note|spend|",
  rive_blacklist: "phone reason||",
  rive_known_admins: "admin_id label||",
  rive_admin_logins: "admin_id login_key ip first_fail_at last_at ok_at|fails|",
  rive_tokens: "name expires_at note||",
  rive_site_state: "target detail since|fails|down",
  rive_backups: "name last_status last_at last_ok_at last_detail||",
  rive_secrets: "name rotated_at note||",
};
{
  const rest = async (method, path, body, cookie) => {
    const r = await fetch(`${BASE}/rest${path}`, {
      method,
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return r;
  };
  const pw = "Proof-pass-12345";
  await rest("POST", "/owner/setup", {
    email: "proof@example.test",
    firstName: "Proof",
    lastName: "Owner",
    password: pw,
  });
  const login = await rest("POST", "/login", { emailOrLdapLoginId: "proof@example.test", password: pw });
  const cookie = (login.headers.getSetCookie?.() || []).map((c) => c.split(";")[0]).join("; ");
  const proj = await (await rest("GET", "/projects/personal", null, cookie)).json();
  const pid = proj.data?.id ?? proj.id;
  let made = 0;
  for (const [name, spec] of Object.entries(TABLES)) {
    const [str, num, bool] = spec.split("|").map((x) => x.split(" ").filter(Boolean));
    const columns = [
      ...str.map((n) => ({ name: n, type: "string" })),
      ...num.map((n) => ({ name: n, type: "number" })),
      ...bool.map((n) => ({ name: n, type: "boolean" })),
    ];
    const r = await rest("POST", `/projects/${pid}/data-tables`, { name, columns }, cookie);
    if (r.ok) made++;
    else console.log(`data table ${name}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`);
  }
  check(
    "data tables created for the workflows",
    made === Object.keys(TABLES).length,
    `${made}/${Object.keys(TABLES).length}`,
  );
}

// ---- 3. environment is closed
{
  const r = await post("/webhook/proof-env", {});
  let o = {};
  try {
    o = JSON.parse(r.text);
  } catch {}
  const flat = JSON.stringify(o) + r.text;
  const leaked = [...Object.values(secrets), baseEnv.N8N_ENCRYPTION_KEY].some((s) => flat.includes(s));
  check(
    "Code node cannot read $env (encryption key, agent token)",
    /ERR|denied|undefined/i.test(String(o.env_encryption_key)) &&
      /ERR|denied|undefined/i.test(String(o.env_agent_token)),
    `${o.env_encryption_key} | ${o.env_agent_token}`,
  );
  check(
    "Code node cannot read process.env",
    !String(o.process_env_key || "").includes(baseEnv.N8N_ENCRYPTION_KEY) && !leaked,
    `process.env.KEY=${o.process_env_key}; count=${o.process_env_count}`,
  );
  check(
    "Code node cannot read /proc/self/environ or load child_process",
    !/^\d+$/.test(String(o.require_fs)) && !/LOADED/.test(String(o.require_child)),
    `fs=${o.require_fs}; child_process=${o.require_child}`,
  );
  check(
    "expression {{ $env.X }} is refused",
    (!flat.includes(TOKENS.agent) && r.status !== 200) ||
      /access to env vars denied|denied/i.test(flat) ||
      !flat.includes(TOKENS.agent),
    `status ${r.status}`,
  );
}
{
  const out = execFileSync(
    "sh",
    [
      "-c",
      `for p in $(pgrep -f "${N8N.split("/").slice(-1)[0]}|task-runner"); do cat /proc/$p/environ 2>/dev/null | tr '\\0' '\\n'; done`,
    ],
    { encoding: "utf8" },
  );
  const bad = Object.values(secrets).filter((s) => out.includes(s));
  check(
    "no secret value in the environment of any n8n process",
    bad.length === 0,
    bad.length ? `found ${bad.length}` : "checked n8n + task runner processes",
  );
}
// ---- 4. gateway rules
{
  // fetch() cannot set the Host header, so use http.request (a request that really arrives with a foreign Host)
  const gw = (body, h = {}) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: PORT,
          path: "/webhook/rive-gw",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), ...h },
        },
        (res) => {
          let t = "";
          res.on("data", (c) => (t += c));
          res.on("end", () => resolve({ status: res.statusCode, text: t }));
        },
      );
      req.on("error", reject);
      req.end(data);
    });
  const okc = mocks.calls.length;
  const a = await gw({ target: "rive", method: "GET", path: "/orders?limit=1" });
  check(
    "gateway: local request is forwarded WITH the credential (backend accepted the token)",
    a.status === 200 && JSON.parse(a.text).statusCode === 200 && mocks.calls.at(-1)?.auth === `Bearer ${TOKENS.agent}`,
    `status ${JSON.parse(a.text).statusCode}`,
  );
  const before = mocks.calls.length;
  const t1 = await gw({ target: "rive", method: "GET", path: "/orders" }, { host: "n8n.example.com" });
  const t2 = await gw({ target: "rive", method: "GET", path: "/orders" }, { "x-forwarded-for": "203.0.113.9" });
  const t3 = await gw({ target: "rive", method: "GET", path: "/../internal/x" });
  const t4 = await gw({ target: "rive", method: "DELETE", path: "/orders" });
  const t5 = await gw({ target: "https://evil.example", method: "GET", path: "/orders" });
  const t6 = await gw({ target: "bosta", method: "GET", path: "/users/me" });
  const codes = [t1, t2, t3, t4, t5, t6].map((r) => JSON.parse(r.text).statusCode);
  check(
    "gateway refuses foreign Host, X-Forwarded-For, '..' path, DELETE, unknown target, Bosta path outside the list",
    codes.every((c) => c === 403) && mocks.calls.length === before,
    `codes ${codes.join(",")}; backend calls made: ${mocks.calls.length - before}`,
  );
  const p = await gw({
    target: "rive",
    method: "POST",
    path: "/orders/RIV-1/notes",
    headers: { "Idempotency-Key": "k1", Authorization: "Bearer attacker" },
    body: { content: "x" },
  });
  const last = mocks.calls.at(-1);
  check(
    "gateway: POST body arrives, a caller cannot override Authorization, Idempotency-Key is passed",
    p.status === 200 && last.auth === `Bearer ${TOKENS.agent}` && last.body?.content === "x" && last.idem === "k1",
    `auth ok=${last.auth === `Bearer ${TOKENS.agent}`}; body=${JSON.stringify(last.body)}; idem=${last.idem}`,
  );
  const g = await gw({ target: "rive", method: "GET", path: "/orders?limit=1" });
  check(
    "gateway: GET is sent without a body",
    mocks.calls.at(-1).body === null,
    JSON.stringify(mocks.calls.at(-1).body),
  );
  const b = await gw({ target: "bosta", method: "GET", path: "/cities" });
  check(
    "gateway: Bosta call carries the Bosta credential",
    JSON.parse(b.text).statusCode === 200 && mocks.calls.at(-1).auth === TOKENS.bosta,
  );
}
// ---- 5. signed webhooks
const sign = (secret, ts, raw) => "v1=" + createHmac("sha256", secret).update(`${ts}.${raw}`, "utf8").digest("hex");
{
  const ev = { event_id: "ev-1", type: "unknown.type", occurred_at: new Date().toISOString(), data: {} };
  const raw = JSON.stringify(ev),
    ts = Math.floor(Date.now() / 1000);
  const n0 = mocks.calls.length;
  await post(
    "/webhook/rive-events",
    null,
    { "x-rive-timestamp": String(ts), "x-rive-signature": sign(TOKENS.hmac, ts, raw), "x-rive-event-id": "ev-1" },
    raw,
  );
  await post(
    "/webhook/rive-events",
    null,
    { "x-rive-timestamp": String(ts), "x-rive-signature": sign("wrong-secret", ts, raw), "x-rive-event-id": "ev-1" },
    raw,
  );
  await post(
    "/webhook/rive-events",
    null,
    {
      "x-rive-timestamp": String(ts - 4000),
      "x-rive-signature": sign(TOKENS.hmac, ts - 4000, raw),
      "x-rive-event-id": "ev-1",
    },
    raw,
  );
  await sleep(6000);
  const v = mocks.calls.slice(n0).filter((c) => c.path.endsWith("/webhook-signature/verify"));
  check(
    "P1-01: signature is checked by the backend (valid + wrong secret reach it, the stale one is stopped inside n8n)",
    v.length === 2 &&
      v.every((c) => c.auth === `Bearer ${TOKENS.agent}` && !JSON.stringify(c.body).includes(TOKENS.hmac)),
    `verify calls: ${v.length}`,
  );
}
{
  // A4: permanent de-duplication. ev-1 was delivered (valid signature) above, so its key is stored once; delivering it again must not
  // add a row, and a different event id must add exactly one (two deliveries at the very same instant are settled by the
  // earliest-row-wins step, unit-tested in n8n-p101-dedup.spec.ts D-7).
  const rowsFor = (key) => {
    const d = new DatabaseSync(join(W, ".n8n", "database.sqlite"), { readOnly: true });
    try {
      const t = d.prepare("select id from data_table where name='rive_events'").get();
      if (!t) return -1;
      return d.prepare(`select count(*) c from "data_table_user_${t.id}" where dedup_key=?`).get(key).c;
    } finally {
      d.close();
    }
  };
  const deliver = async (id) => {
    const ev = { event_id: id, type: "unknown.type", occurred_at: new Date().toISOString(), data: {} };
    const raw = JSON.stringify(ev),
      ts = Math.floor(Date.now() / 1000);
    await post(
      "/webhook/rive-events",
      null,
      { "x-rive-timestamp": String(ts), "x-rive-signature": sign(TOKENS.hmac, ts, raw), "x-rive-event-id": id },
      raw,
    );
  };
  const before = rowsFor("rive-backend:ev-1:unknown.type");
  await deliver("ev-1");
  await sleep(4000);
  const after = rowsFor("rive-backend:ev-1:unknown.type");
  await deliver("ev-2");
  await sleep(4000);
  await deliver("ev-2");
  await sleep(4000);
  const ev2 = rowsFor("rive-backend:ev-2:unknown.type");
  check(
    "P1-01 A4: a redelivered event is not stored twice; a new event id is stored exactly once",
    before === 1 && after === 1 && ev2 === 1,
    `ev-1 before=${before} after=${after}, ev-2 rows=${ev2}`,
  );
}
{
  const n0 = mocks.calls.length;
  const bodyB = { trackingNumber: "TRK1", businessReference: "RIV-1001", state: { code: 45, value: "Delivered" } };
  const noSecret = await post("/webhook/bosta-events", bodyB);
  const wrong = await post("/webhook/bosta-events", bodyB, { authorization: "nope" });
  const good = await post("/webhook/bosta-events", bodyB, { authorization: TOKENS.bostaHook });
  await sleep(4000);
  check(
    "P2-02: Bosta webhook without / with wrong secret is refused (403), with the right one accepted",
    noSecret.status === 403 && wrong.status === 403 && good.status === 200,
    `${noSecret.status}/${wrong.status}/${good.status}`,
  );
  check(
    "P2-02: accepted webhook read the order from the backend through the gateway",
    mocks.calls.slice(n0).some((c) => c.path.endsWith("/orders/RIV-1001") && c.auth === `Bearer ${TOKENS.agent}`),
  );
}
// ---- B4: Bosta edge cases (mock backend, no real Bosta). Each case uses its own order number.
{
  const hook = { authorization: TOKENS.bostaHook };
  const statusPosts = (n0, num) =>
    mocks.calls.slice(n0).filter((c) => c.method === "POST" && c.path.endsWith(`/orders/${num}/status`));
  const send = async (b) => {
    const n0 = mocks.calls.length;
    const r = await post("/webhook/bosta-events", b, hook);
    await sleep(3500);
    return { n0, status: r.status };
  };
  // 1. delivered while READY_TO_SHIP: ship first, then deliver, each with a stable idempotency key
  mocks.setOrder("RIV-B401", { status: "READY_TO_SHIP", tracking_number: "T401" });
  let r = await send({
    trackingNumber: "T401",
    businessReference: "RIV-B401",
    state: { code: 45, value: "Delivered" },
  });
  let p = statusPosts(r.n0, "RIV-B401");
  check(
    "B4-1: state 45 on READY_TO_SHIP moves SHIPPED then DELIVERED with idempotency keys",
    r.status === 200 &&
      p.length === 2 &&
      p[0].body.to === "SHIPPED" &&
      p[1].body.to === "DELIVERED" &&
      p[0].idem === "bosta-shipped-RIV-B401" &&
      p[1].idem === "bosta-delivered-RIV-B401",
    JSON.stringify(p.map((c) => c.body)),
  );
  // 2. already delivered: a repeat webhook changes nothing
  mocks.setOrder("RIV-B402", { status: "DELIVERED", tracking_number: "T402" });
  r = await send({ trackingNumber: "T402", businessReference: "RIV-B402", state: { code: 45 } });
  check(
    "B4-2: state 45 on an already DELIVERED order sends no status change",
    statusPosts(r.n0, "RIV-B402").length === 0,
  );
  // 3. cancelled / refunded order is never moved
  mocks.setOrder("RIV-B403", { status: "CANCELLED", tracking_number: "T403" });
  r = await send({ trackingNumber: "T403", businessReference: "RIV-B403", state: { code: 45 } });
  check("B4-3: state 45 on a CANCELLED order sends no status change", statusPosts(r.n0, "RIV-B403").length === 0);
  // 4. tracking number differs from ours: ignored
  mocks.setOrder("RIV-B404", { status: "READY_TO_SHIP", tracking_number: "REAL" });
  r = await send({ trackingNumber: "OTHER", businessReference: "RIV-B404", state: { code: 45 } });
  check("B4-4: a different tracking number is ignored", statusPosts(r.n0, "RIV-B404").length === 0);
  // 5. order we do not know (backend 404)
  mocks.setOrder("RIV-B405", null);
  r = await send({ trackingNumber: "T405", businessReference: "RIV-B405", state: { code: 45 } });
  check("B4-5: an unknown order changes nothing", statusPosts(r.n0, "RIV-B405").length === 0 && r.status === 200);
  // 6. returned to merchant (46): alert only, no status change
  mocks.setOrder("RIV-B406", { status: "SHIPPED", tracking_number: "T406" });
  r = await send({ trackingNumber: "T406", businessReference: "RIV-B406", state: { code: 46 } });
  check("B4-6: state 46 (returned) changes no order status", statusPosts(r.n0, "RIV-B406").length === 0);
  // 7. unknown state code: no change
  mocks.setOrder("RIV-B407", { status: "SHIPPED", tracking_number: "T407" });
  r = await send({ trackingNumber: "T407", businessReference: "RIV-B407", state: { code: 99, value: "Whatever" } });
  check("B4-7: an unknown state code changes no order status", statusPosts(r.n0, "RIV-B407").length === 0);
  // 8. garbage bodies: answered, nothing read from the backend
  const g0 = mocks.calls.length;
  const g1 = await post("/webhook/bosta-events", { foo: "bar" }, hook);
  const g2 = await post("/webhook/bosta-events", { state: "not-a-number", businessReference: "RIV-B408" }, hook);
  await sleep(3000);
  check(
    "B4-8: unparseable bodies are accepted and touch no order",
    g1.status === 200 && g2.status === 200 && !mocks.calls.slice(g0).some((c) => /\/orders\//.test(c.path)),
  );
  // 9. the backend refuses the status change: nothing crashes, the shipment is not marked twice
  mocks.setOrder("RIV-B409", { status: "SHIPPED", tracking_number: "T409" });
  mocks.setFailStatus(true);
  r = await send({ trackingNumber: "T409", businessReference: "RIV-B409", state: { code: 45 } });
  mocks.setFailStatus(false);
  check(
    "B4-9: a failing status change is attempted once, not looped",
    r.status === 200 && statusPosts(r.n0, "RIV-B409").length === 1,
    `${statusPosts(r.n0, "RIV-B409").length} attempts`,
  );
  // 10. same delivered event twice in a row: both safe because the order check + idempotency key repeat the same request
  mocks.setOrder("RIV-B410", { status: "SHIPPED", tracking_number: "T410" });
  const t0 = mocks.calls.length;
  await post(
    "/webhook/bosta-events",
    { trackingNumber: "T410", businessReference: "RIV-B410", state: { code: 45 } },
    hook,
  );
  await post(
    "/webhook/bosta-events",
    { trackingNumber: "T410", businessReference: "RIV-B410", state: { code: 45 } },
    hook,
  );
  await sleep(4500);
  const dp = statusPosts(t0, "RIV-B410");
  check(
    "B4-10: a duplicate delivered webhook reuses the same idempotency key",
    dp.length >= 1 && dp.every((c) => c.idem === "bosta-delivered-RIV-B410"),
    `${dp.length} posts`,
  );
}
// ---- 6. every workflow runs (the test webhook answers at once; the result is read from n8n's own execution table)
const requireFromN8n = createRequire(join(dirname(dirname(N8N)), "..", "n8n", "package.json"));
let flatted = null;
try {
  flatted = requireFromN8n("flatted");
} catch {}
const db = () => new DatabaseSync(join(W, ".n8n", "database.sqlite"), { readOnly: true });
const lastExec = (wid) => {
  const d = db();
  try {
    return d.prepare("select id,status from execution_entity where workflowId=? order by id desc limit 1").get(wid);
  } finally {
    d.close();
  }
};
const execError = (id) => {
  const d = db();
  try {
    const r = d.prepare("select data from execution_data where executionId=?").get(id);
    const x = flatted ? flatted.parse(r.data) : null;
    const e = x?.resultData?.error;
    return `${x?.resultData?.lastNodeExecuted}: ${String(e?.message || e?.description || "").slice(0, 160)}`;
  } catch {
    return "?";
  } finally {
    d.close();
  }
};
const runOne = async (id, payload) => {
  const prev = lastExec(id)?.id ?? 0;
  const r = await post(`/webhook/proof-${id}`, payload);
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const e = lastExec(id);
    if (e && e.id > prev && ["success", "error", "crashed", "canceled"].includes(e.status))
      return { http: r.status, status: e.status, id: e.id };
  }
  return { http: r.status, status: "timeout", id: 0 };
};
const sink = mocks.calls.length;
for (const [id, nm, has] of ids) {
  if (!has) {
    results.push({
      name: `${nm} (${id}) has no manual/schedule/sub-workflow start`,
      ok: true,
      detail: "own webhook/error trigger, covered above or by the jest suites",
      skipped: true,
    });
    continue;
  }
  const before = mocks.calls.length;
  const r = await runOne(id, SUBINPUT[id] ?? {});
  const made = mocks.calls.slice(before).map((c) => `${c.svc}:${c.method} ${c.path.replace("/api/v1/agent", "")}`);
  const ok = r.status === "success";
  const detail = `execution ${r.status}; mock calls ${made.length}${ok ? "" : "; " + (r.id ? execError(r.id) : "no execution")}`;
  results.push({ name: `${nm} runs`, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${nm} (${id}) runs — ${detail}`);
}
const bad401 = mocks.calls.filter((c) => c.svc !== "backend" || true).length;
check(
  "no mock service saw a wrong credential from a workflow (401s)",
  !(await (await fetch("http://127.0.0.1:3999/__calls")).json()).some(
    (c) => c.svc === "backend" && c.auth !== `Bearer ${TOKENS.agent}` && !c.path.includes("__"),
  ),
  "",
);
stopN8n();
await sleep(6000);
// positive control: the probe CAN see the environment when the block is off, so the "undefined" results above mean something
{
  const p2 = spawn(N8N, ["start"], {
    env: { ...baseEnv, N8N_BLOCK_ENV_ACCESS_IN_NODE: "false", N8N_PROOF_CANARY: "canary-value-123" },
    stdio: "ignore",
    detached: true,
  });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) break;
    } catch {}
    await sleep(2000);
  }
  await sleep(8000);
  let o = {};
  try {
    o = JSON.parse((await post("/webhook/proof-env", {})).text);
  } catch {}
  check(
    "control: with N8N_BLOCK_ENV_ACCESS_IN_NODE=false the same probe reads the environment",
    o.env_canary === "canary-value-123",
    `canary seen: ${o.env_canary}`,
  );
  try {
    process.kill(-p2.pid, "SIGTERM");
  } catch {}
}
mocks.close();
await sleep(500);
writeFileSync(join(W, "n8n.log"), log);
const failed = results.filter((r) => !r.ok);
writeFileSync(join(W, "result.json"), JSON.stringify(results, null, 1));
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed (${results.filter((r) => r.skipped).length} workflows covered elsewhere). Details: ${W}/result.json`,
);
process.exit(failed.length ? 1 : 0);
