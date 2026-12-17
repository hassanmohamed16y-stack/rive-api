/** P3 batch 3.5, VPS network surface and n8n isolation. Reads repository files only (Caddy/Docker are not run). */
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

function block(text: string, header: string): string {
  const start = text.indexOf(`\n${header} {`);
  if (start < 0) throw new Error(`block not found: ${header}`);
  let depth = 0;
  for (let i = start + 1 + header.length + 1; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced");
}

describe("P2-F-001 + P2b-S3-017: the full-stack Caddyfile gives the admin host the same headers as Caddyfile.web", () => {
  const caddy = read("deploy/Caddyfile");
  it("defines (admin_security) and the admin host imports it", () => {
    const snippet = block(caddy, "(admin_security)");
    expect(snippet).toMatch(/Content-Security-Policy "[^"]*frame-ancestors 'none'[^"]*object-src 'none'/);
    expect(snippet).toContain('Cross-Origin-Opener-Policy "same-origin"');
    expect(snippet).toContain("Permissions-Policy");
    expect(snippet).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
    expect(block(caddy, "admin.{$DOMAIN}")).toContain("import admin_security");
  });
  it("is identical to Caddyfile.web's snippet (one policy, two files)", () => {
    expect(block(caddy, "(admin_security)")).toBe(block(read("deploy/Caddyfile.web"), "(admin_security)"));
  });
});

describe("P2-D-002: the Agent API is not reachable from the internet", () => {
  it.each(["deploy/Caddyfile", "deploy/Caddyfile.lite", "deploy/Caddyfile.web"])(
    "%s answers 404 for /api/v1/agent/*",
    (f) => {
      const text = read(f);
      expect(text).toMatch(/(path|handle) \/api\/v1\/agent\/\*/);
      expect(text).toMatch(/respond @agent 404|handle \/api\/v1\/agent\/\* \{\s*respond 404/);
    },
  );
  it("setup.sh writes a SCOPED token (AGENT_SERVICE_TOKENS) and the legacy token is not accepted in production", () => {
    expect(read("deploy/setup.sh")).toMatch(/AGENT_SERVICE_TOKENS=n8n\|/);
    const guard = read("src/agent-api/agent-service-token.guard.ts");
    expect(guard).toMatch(/NODE_ENV === "production"/);
  });
});

describe("P2-D-001 + P2b-S3-005: n8n", () => {
  const compose = read("deploy/docker-compose.yml");
  const n8n = compose.slice(compose.indexOf("\n  n8n:"), compose.indexOf("\n  caddy:"));
  it("uses its own limited database role, not the store's superuser", () => {
    expect(n8n).toMatch(/DB_POSTGRESDB_USER: n8n\b/);
    expect(n8n).toMatch(/DB_POSTGRESDB_PASSWORD: "?\$\{N8N_DB_PASSWORD/);
    expect(n8n).not.toMatch(/DB_POSTGRESDB_USER: rive/);
    expect(n8n).not.toContain("POSTGRES_PASSWORD");
  });
  it("the init script creates that role owning only the n8n database", () => {
    const sql = read("deploy/postgres-init/01-n8n.sh");
    expect(sql).toMatch(/CREATE ROLE n8n/);
    expect(sql).toMatch(/NOSUPERUSER/);
    expect(sql).toMatch(/OWNER n8n/);
  });
  it("the public n8n host serves the editor only to an allow-list, but keeps webhooks reachable", () => {
    for (const f of ["deploy/Caddyfile", "deploy/Caddyfile.lite", "deploy/Caddyfile.web"]) {
      const host = block(read(f), "n8n.{$DOMAIN}");
      expect(host).toContain("N8N_UI_ALLOWED_IPS");
      expect(host).toMatch(/not path \/webhook\/\*/);
      expect(host).toMatch(/respond @ui_blocked 403/);
    }
    expect(read("deploy/docker-compose.yml")).toContain("N8N_UI_ALLOWED_IPS");
  });
  it("n8n does not receive the Postgres password, the legacy all-scope token, or ANY agent token (it is a credential, see deploy/n8n/import.sh)", () => {
    expect(n8n).not.toMatch(/AGENT_SERVICE_TOKEN|AGENT_N8N_TOKEN/);
    expect(n8n).not.toContain("${AGENT_SERVICE_TOKEN}");
  });
});

describe("P2b-S3-025: the restore procedure covers the encryption keys that no backup holds", () => {
  const runbook = read("docs/OPERATIONS_RUNBOOK.md");
  it.each(["TWO_FACTOR_ENCRYPTION_KEY", "N8N_ENCRYPTION_KEY", "BACKUP_PASSPHRASE"])("names %s", (k) => {
    const section = runbook.slice(runbook.indexOf("مفاتيح لا تُستعاد النسخة بدونها"));
    expect(section).toContain(k);
  });
});

describe("P3-5-S3-021 full-stack cron dispatches the notification outbox", () => {
  it("P3-5-S3-021a: docker-compose.yml has a notifications-dispatch cron line like the lite file", () => {
    const full = read("deploy/docker-compose.yml");
    expect(full).toMatch(/cron-job\.sh notifications-dispatch \d+ \/api\/v1\/internal\/notifications\/dispatch/);
  });
});

describe("P3-5b the n8n editor allow-list uses the real client address (Cloudflare in front)", () => {
  const files = ["deploy/Caddyfile", "deploy/Caddyfile.lite", "deploy/Caddyfile.web"];
  const CF_RANGES = [
    "173.245.48.0/20",
    "103.21.244.0/22",
    "103.22.200.0/22",
    "103.31.4.0/22",
    "141.101.64.0/18",
    "108.162.192.0/18",
    "190.93.240.0/20",
    "188.114.96.0/20",
    "197.234.240.0/22",
    "198.41.128.0/17",
    "162.158.0.0/15",
    "104.16.0.0/13",
    "104.24.0.0/14",
    "172.64.0.0/13",
    "131.0.72.0/22",
    "2400:cb00::/32",
    "2606:4700::/32",
    "2803:f800::/32",
    "2405:b500::/32",
    "2405:8100::/32",
    "2a06:98c0::/29",
    "2c0f:f248::/32",
  ];
  const trusted = (txt: string) => {
    const m = txt.match(/trusted_proxies static\s+([^\n]+)/);
    return m ? m[1].trim().split(/\s+/) : [];
  };

  it.each(files)("P3-5b-a: %s matches the editor allow-list on client_ip, never remote_ip", (f) => {
    const txt = read(f);
    expect(txt).not.toMatch(/remote_ip/);
    expect(txt).toMatch(/not client_ip \{\$N8N_UI_ALLOWED_IPS:127\.0\.0\.1\}/);
  });

  it.each(files)("P3-5b-b: %s trusts the forwarded address only from Cloudflare ranges", (f) => {
    const txt = read(f);
    expect(trusted(txt).sort()).toEqual([...CF_RANGES].sort());
    expect(txt).toMatch(/client_ip_headers CF-Connecting-IP/);
    // never trust everybody: a client could then choose its own address
    expect(txt).not.toMatch(/trusted_proxies static[^\n]*(0\.0\.0\.0\/0|::\/0|private_ranges)/);
  });

  it("P3-5b-c: the three files carry the same list", () => {
    const lists = files.map((f) => trusted(read(f)).sort().join(","));
    expect(new Set(lists).size).toBe(1);
  });

  it("P3-5b-d: the deploy README tells the owner to re-check the list against Cloudflare's published ranges", () => {
    expect(read("deploy/README.md")).toContain("https://www.cloudflare.com/ips/");
  });
});
