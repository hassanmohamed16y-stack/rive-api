import { mkdtempSync, readdirSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/** n8n secrets are credentials, `$env` is closed (N8N_BLOCK_ENV_ACCESS_IN_NODE=true). The real-n8n proof is deploy/n8n/proof/run-proof.mjs. */
const ROOT = join(__dirname, "..", "..");
const WF = join(ROOT, "deploy", "n8n-workflows");
const files = readdirSync(WF).filter((f) => /^P\d-\d+_.*\.json$/.test(f));
const SECRETS = [
  "AGENT_SERVICE_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "BOSTA_API_KEY",
  "ANTHROPIC_API_KEY",
  "BOSTA_WEBHOOK_SECRET",
  "RIVE_AGENT_WEBHOOK_SECRET",
];
const req = (rel: string) => require(join(ROOT, rel)); // eslint-disable-line @typescript-eslint/no-require-imports

describe("n8n workflows: no secret is read from $env, nothing is active in the repository", () => {
  it("N1: no workflow file reads a secret with $env / process.env / $vars", () => {
    const bad: string[] = [];
    for (const f of files) {
      const t = readFileSync(join(WF, f), "utf8");
      for (const s of SECRETS) if (new RegExp(`\\$env\\.${s}\\b|process\\.env\\.${s}`).test(t)) bad.push(`${f}: ${s}`);
      if (/process\.env|\$vars\b/.test(t)) bad.push(`${f}: process.env/$vars`);
    }
    expect(bad).toEqual([]);
  });
  it("N2: every workflow file is inactive (the owner publishes by hand after import)", () => {
    const active = files.filter((f) => JSON.parse(readFileSync(join(WF, f), "utf8")).active !== false);
    expect(active).toEqual([]);
  });
  it("N3: Code nodes reach the backend and Bosta only through the gateway P0-01, never with a token of their own", () => {
    for (const f of files) {
      const wf = JSON.parse(readFileSync(join(WF, f), "utf8"));
      for (const n of wf.nodes.filter((x: any) => x.type === "n8n-nodes-base.code")) {
        const c: string = n.parameters.jsCode;
        expect(c).not.toMatch(/Authorization:\s*(?:'Bearer '|key\b|token\b)/);
        expect(c).not.toMatch(/api\.telegram\.org|app\.bosta\.co|api\.anthropic\.com/);
      }
    }
  });
  it("N4: HTTP Request and Telegram nodes use credentials, not header values or URLs carrying a secret", () => {
    for (const f of files) {
      const wf = JSON.parse(readFileSync(join(WF, f), "utf8"));
      for (const n of wf.nodes) {
        const p = JSON.stringify(n.parameters);
        expect(p).not.toMatch(/api\.telegram\.org/);
        if (n.type === "n8n-nodes-base.httpRequest" && /Bearer|x-api-key/i.test(p))
          throw new Error(`${f}: ${n.name} carries a header secret`);
        if (n.type === "n8n-nodes-base.telegram") expect(n.credentials?.telegramApi?.id).toBe("rivTelegram1");
      }
    }
  });
  it("N5: the compose files close $env and give the n8n container none of the secrets", () => {
    for (const f of ["docker-compose.yml", "docker-compose.lite.yml"]) {
      const t = readFileSync(join(ROOT, "deploy", f), "utf8");
      const n8n = t.slice(
        t.indexOf("\n  n8n:"),
        t.indexOf("\n  ", t.indexOf("\n  n8n:") + 8 + t.slice(t.indexOf("\n  n8n:") + 8).search(/\n {2}[a-z]/)),
      );
      expect(n8n).toMatch(/N8N_BLOCK_ENV_ACCESS_IN_NODE: "true"/);
      for (const s of [...SECRETS, "TELEGRAM_OWNER_CHAT_ID", "SEND_MODE"])
        expect(n8n).not.toMatch(new RegExp(`^\\s+${s}:`, "m"));
    }
  });
  it("N6: the gateway is internal-only (Caddy hides it) and checks its caller", () => {
    for (const f of ["Caddyfile", "Caddyfile.lite", "Caddyfile.web"])
      expect(readFileSync(join(ROOT, "deploy", f), "utf8")).toMatch(/@internal_gateway path \/webhook\/rive-gw/);
    const gw = JSON.parse(readFileSync(join(WF, "P0-01_backend_gateway.json"), "utf8"));
    const code: string = gw.nodes.find((n: any) => n.name === "فحص الطلب").parameters.jsCode;
    expect(code).toMatch(/127\\\.0\\\.0\\\.1\|localhost/);
    expect(code).toMatch(/x-forwarded-for/);
    expect(JSON.stringify(gw)).not.toMatch(/Bearer/);
  });
});

describe("n8n import tooling", () => {
  it("N7: prepare-workflows turns every file into text without $env and refuses an unknown $env name", () => {
    const { prepare, substitute } = req("deploy/n8n/prepare-workflows.cjs");
    const out = mkdtempSync(join(tmpdir(), "n8nprep-"));
    expect(
      prepare(WF, out, {
        RIVE_API_URL: "http://backend:3000",
        TELEGRAM_OWNER_CHAT_ID: "42",
        TELEGRAM_BOT_TOKEN: "x".repeat(20),
      }),
    ).toBe(files.length);
    for (const f of readdirSync(out)) {
      const t = readFileSync(join(out, f), "utf8");
      expect(t).not.toMatch(/\$env|process\.env|\$vars/);
      expect(JSON.parse(t).active).toBe(false);
    }
    expect(() => substitute("{{ $env.SOMETHING_ELSE }}", {})).toThrow(/unknown/);
    expect(substitute("a $env.SEND_MODE b $env.TELEGRAM_CONFIGURED", { SEND_MODE: 'x"y' })).toBe(
      'a \\"x\\\\\\"y\\" b false',
    );
  });
  it("N8: credentials are limited to their host; an empty secret creates no credential; the webhook secret is never usable by an HTTP node", () => {
    const { buildCredentials } = req("deploy/n8n/credentials.cjs");
    expect(buildCredentials({})).toEqual([]);
    const c = buildCredentials({
      AGENT_N8N_TOKEN: "t",
      RIVE_API_URL: "http://backend:3000",
      BOSTA_API_KEY: "b",
      ANTHROPIC_API_KEY: "a",
      TELEGRAM_BOT_TOKEN: "x",
      BOSTA_WEBHOOK_SECRET: "w",
    });
    const by = Object.fromEntries(c.map((x: any) => [x.id, x]));
    expect(by.rivAgentTok1.data).toMatchObject({
      value: "Bearer t",
      allowedHttpRequestDomains: "domains",
      allowedDomains: "backend",
    });
    expect(by.rivBostaKey1.data.allowedDomains).toBe("app.bosta.co");
    expect(by.rivAnthropic1.data.allowedDomains).toBe("api.anthropic.com");
    expect(by.rivBostaHook1.data.allowedHttpRequestDomains).toBe("none");
    expect(by.rivTelegram1.type).toBe("telegramApi");
  });
});
