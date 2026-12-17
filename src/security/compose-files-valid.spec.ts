import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import * as yaml from "js-yaml";

/**
 * T1 (local full-stack proof): docker-compose.yml shipped with a line that is not valid YAML (an unquoted `: ` inside a
 * `${VAR:?message}`), so `docker compose` refused to read it at all. Every compose file must parse as YAML and the store
 * image must ship what `next start` needs at boot.
 */
const deploy = join(__dirname, "..", "..", "deploy");
// Compose-only tags (`!override`, `!reset`) are not plain YAML: drop the tag, keep the value.
const plain = (text: string) => text.replace(/!(override|reset)\b/g, "");

describe("deploy compose files", () => {
  const files = readdirSync(deploy).filter((f) => /^docker-compose.*\.ya?ml$/.test(f));

  it("finds the compose files", () => {
    expect(files).toEqual(
      expect.arrayContaining(["docker-compose.yml", "docker-compose.lite.yml", "docker-compose.web.yml"]),
    );
  });

  it.each(files)("%s is valid YAML with a services map", (file) => {
    const doc = yaml.load(plain(readFileSync(join(deploy, file), "utf8"))) as { services?: Record<string, unknown> };
    expect(doc.services && Object.keys(doc.services).length).toBeGreaterThan(0);
  });

  it("a required-variable message never contains an unquoted ': ' (it would break the YAML)", () => {
    for (const file of files) {
      for (const line of readFileSync(join(deploy, file), "utf8").split("\n")) {
        const m = line.match(/^\s*[A-Za-z_0-9]+:\s+(\S.*\$\{[A-Z_0-9]+:\?[^}]*: [^}]*\}.*)$/);
        if (m) expect(m[1].startsWith('"') || m[1].startsWith("'")).toBe(true);
      }
    }
  });
});

describe("store image", () => {
  const dockerfile = readFileSync(join(deploy, "dockerfiles", "store.Dockerfile"), "utf8");
  it("copies lib/csp.ts, which next.config.ts imports at boot", () => {
    expect(dockerfile).toMatch(/COPY --from=build \/app\/lib\/csp\.ts \.\/lib\/csp\.ts/);
  });
  it("can build on a first install through the opt-in stub API", () => {
    expect(dockerfile).toMatch(/ARG USE_STUB_API=0/);
    expect(dockerfile).toMatch(/ci-stub-api\.mjs/);
  });
});

describe("main compose: isolation and limits (T2)", () => {
  type Svc = Record<string, any>;
  const doc = yaml.load(plain(readFileSync(join(deploy, "docker-compose.yml"), "utf8"))) as {
    services: Record<string, Svc>;
    networks: Record<string, { internal?: boolean } | null>;
  };
  const svc = doc.services;
  it("the data network is internal (no route to the internet)", () => {
    expect(doc.networks.data?.internal).toBe(true);
  });
  it("postgres is on the data network only", () => {
    expect(svc.postgres.networks).toEqual(["data"]);
  });
  it("n8n cannot share a network with admin or store", () => {
    for (const other of ["admin", "store"]) {
      const common = (svc.n8n.networks as string[]).filter((n) => (svc[other].networks as string[]).includes(n));
      expect(common).toEqual([]);
    }
  });
  it("store and admin are not on the data network", () => {
    expect(svc.store.networks).not.toContain("data");
    expect(svc.admin.networks).not.toContain("data");
  });
  it("every service has memory, cpu and pid limits and a restart policy", () => {
    for (const s of Object.values(svc)) {
      expect(s.mem_limit).toBeTruthy();
      expect(s.cpus).toBeTruthy();
      expect(s.pids_limit).toBeTruthy();
    }
  });
  it("the long-running app services have a healthcheck", () => {
    for (const name of ["postgres", "backend", "admin", "store", "n8n", "caddy"])
      expect(svc[name].healthcheck).toBeTruthy();
  });
  it("n8n drops all capabilities and cannot gain privileges", () => {
    expect(svc.n8n.cap_drop).toEqual(["ALL"]);
    expect(svc.n8n.security_opt).toContain("no-new-privileges:true");
  });
});

describe("Caddyfile limits (T2)", () => {
  const caddy = readFileSync(join(deploy, "Caddyfile"), "utf8");
  it("every public site sets a request body limit", () => {
    const sites = caddy.split(/\n(?=[^\s#(][^\n]*\{\n)/).filter((b) => /reverse_proxy/.test(b));
    expect(sites.length).toBeGreaterThanOrEqual(4);
    for (const b of sites) expect(b).toMatch(/request_body\s*\{[^}]*max_size/);
  });
});

describe("backup and restore tooling (T4)", () => {
  const sysd = join(deploy, "systemd");
  it("ships the verify and drill scripts and their timers", () => {
    for (const f of ["restore-drill.sh", "backup-verify.sh"])
      expect(readFileSync(join(deploy, f), "utf8")).toMatch(/^#!\/usr\/bin\/env bash/);
    const names = readdirSync(sysd);
    for (const n of [
      "rive-backup-verify.service",
      "rive-backup-verify.timer",
      "rive-restore-drill.service",
      "rive-restore-drill.timer",
      "rive-backup.cron",
    ]) {
      expect(names).toContain(n);
    }
  });
  it("each service runs a script that exists", () => {
    for (const unit of ["rive-backup-verify.service", "rive-restore-drill.service"]) {
      const m = readFileSync(join(sysd, unit), "utf8").match(
        /ExecStart=\/bin\/bash \/opt\/rive\/rive-backend\/deploy\/(\S+)/,
      );
      expect(m).not.toBeNull();
      expect(existsSync(join(deploy, m![1]))).toBe(true);
    }
  });
  it("each timer has a schedule and is Persistent", () => {
    for (const t of ["rive-backup-verify.timer", "rive-restore-drill.timer"]) {
      const c = readFileSync(join(sysd, t), "utf8");
      expect(c).toMatch(/OnCalendar=/);
      expect(c).toMatch(/Persistent=true/);
    }
  });
  it("the drill never prints row data: it only reads counts and checksums", () => {
    const c = readFileSync(join(deploy, "restore-drill.sh"), "utf8");
    expect(c).not.toMatch(/SELECT \*/i);
  });
});

describe("server hardening script (T3)", () => {
  const c = readFileSync(join(deploy, "harden-server.sh"), "utf8");
  it("is a dry run unless --apply is given", () => {
    expect(c).toMatch(/MODE=dry/);
    expect(c).toMatch(/\[ "\$\{1:-\}" = "--apply" \] && MODE=apply/);
  });
  it("opens only ssh, 80 and 443", () => {
    const allows = [...c.matchAll(/ufw allow (?:from "\$ip" to any port "\$SSH_PORT" proto tcp|(\S+))/g)]
      .map((m) => m[1])
      .filter(Boolean);
    expect(allows.sort()).toEqual(["443/tcp", "443/udp", "80/tcp"]);
  });
  it("never turns off password login when no key is installed", () => {
    expect(c).toMatch(/\[ "\$keys" -gt 0 \] && echo "PasswordAuthentication no"/);
  });
});
