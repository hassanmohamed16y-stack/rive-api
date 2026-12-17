import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/** T10: the host watchdog runs against stub df/free/docker/curl/openssl (nothing real is touched, nothing is sent). */
const SCRIPT = join(__dirname, "..", "..", "deploy", "monitoring", "host-watch.sh");
const stub = (dir: string, name: string, body: string) => {
  writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, name), 0o755);
};

function setup(
  o: {
    disk?: number;
    memUsedPct?: number;
    containers?: string;
    backupAgeH?: number | null;
    certDays?: number;
    health?: number;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "hw-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const backups = join(root, "backups");
  mkdirSync(backups);
  if (o.backupAgeH !== null) {
    const f = join(backups, "rive-2026.dump.enc");
    writeFileSync(f, "x");
    const t = Date.now() / 1000 - (o.backupAgeH ?? 2) * 3600;
    utimesSync(f, t, t);
  }
  stub(
    bin,
    "df",
    `echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "/dev/x 100 ${o.disk ?? 40} 60 ${o.disk ?? 40}% /"`,
  );
  const used = o.memUsedPct ?? 40;
  stub(
    bin,
    "free",
    `echo "              total used free shared buff/cache available"; echo "Mem: 1000 500 100 0 400 ${1000 - used * 10}"`,
  );
  stub(bin, "docker", `printf '%s\\n' ${o.containers ?? "rive-backend rive-n8n"}`);
  const end = new Date(Date.now() + (o.certDays ?? 60) * 86400000).toUTCString();
  stub(bin, "openssl", `echo "notAfter=${end}"`);
  stub(
    bin,
    "curl",
    `case "$*" in *api.telegram.org*) printf "CALL %s\\n" "$(echo "$*" | tr "\\n" " ")" >> "${join(root, "telegram.log")}";; *) printf '%s' ${o.health ?? 200};; esac`,
  );
  return { root, bin, backups };
}
function run(s: ReturnType<typeof setup>, env: Record<string, string> = {}) {
  const r = spawnSync("sh", [SCRIPT], {
    env: {
      PATH: `${s.bin}:/usr/bin:/bin`,
      WATCH_BACKUP_DIR: s.backups,
      WATCH_STATE: join(s.root, "state"),
      WATCH_TLS_HOST: "shop.example.test",
      WATCH_HEALTH_URL: "https://shop.example.test/health",
      ...env,
    },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("T10 host watchdog", () => {
  it("HW-1 a healthy host: every line OK, exit 0", () => {
    const r = run(setup());
    expect(
      r.out
        .split("\n")
        .filter(Boolean)
        .every((l) => l.startsWith("OK ")),
    ).toBe(true);
    expect(r.out).toMatch(/disk/);
    expect(r.out).toMatch(/backup/);
    expect(r.code).toBe(0);
  });

  it("HW-2 a full disk is CRIT (exit 2), 85% is WARN (exit 1)", () => {
    expect(run(setup({ disk: 95 })).out).toContain("CRIT disk");
    expect(run(setup({ disk: 95 })).code).toBe(2);
    const w = run(setup({ disk: 85 }));
    expect(w.out).toContain("WARN disk");
    expect(w.code).toBe(1);
  });

  it("HW-3 a stopped container is CRIT by name; docker answering nothing is CRIT", () => {
    const r = run(setup({ containers: "rive-backend" }));
    expect(r.out).toContain("OK container:rive-backend");
    expect(r.out).toContain("CRIT container:rive-n8n");
    expect(r.code).toBe(2);
    expect(run(setup({ containers: "" })).out).toContain("CRIT containers");
  });

  it("HW-4 a stale or missing backup is flagged (30h WARN, 60h CRIT, none CRIT)", () => {
    expect(run(setup({ backupAgeH: 40 })).out).toContain("WARN backup");
    expect(run(setup({ backupAgeH: 60 })).out).toContain("CRIT backup");
    expect(run(setup({ backupAgeH: null })).out).toContain("CRIT backup no backup file");
  });

  it("HW-5 certificate days left and a failing health URL", () => {
    expect(run(setup({ certDays: 10 })).out).toContain("WARN tls");
    expect(run(setup({ certDays: 2 })).out).toContain("CRIT tls");
    expect(run(setup({ health: 502 })).out).toContain("CRIT health HTTP 502");
  });

  it("HW-6 TLS and health checks are skipped when not configured", () => {
    const r = run(setup(), { WATCH_TLS_HOST: "", WATCH_HEALTH_URL: "" });
    expect(r.out).not.toMatch(/tls|health/);
  });

  it("HW-7 no Telegram call without a token; with one, only a CHANGE is sent (and the recovery)", () => {
    const s = setup({ disk: 95 });
    run(s);
    expect(existsSync(join(s.root, "telegram.log"))).toBe(false);
    const env = { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "123" };
    run(s, env);
    const first = readFileSync(join(s.root, "telegram.log"), "utf8").split("\n").filter(Boolean).length;
    expect(first).toBe(1);
    run(s, env); // same state: silent
    expect(readFileSync(join(s.root, "telegram.log"), "utf8").split("\n").filter(Boolean).length).toBe(1);
    stub(s.bin, "df", `echo "Filesystem 1024-blocks Used Available Capacity Mounted"; echo "/dev/x 100 40 60 40% /"`);
    run(s, env); // recovered: one more message
    const log = readFileSync(join(s.root, "telegram.log"), "utf8").split("\n").filter(Boolean);
    expect(log.length).toBe(2);
    expect(log[1]).toContain("disk");
  });

  it("HW-8 the systemd files are shipped but nothing in the repository enables them", () => {
    const dir = join(__dirname, "..", "..", "deploy");
    const timer = readFileSync(join(dir, "monitoring", "systemd", "rive-host-watch.timer"), "utf8");
    expect(timer).toMatch(/NOT enabled/);
    for (const f of ["setup.sh", "setup-lite.sh", "update.sh", "harden-server.sh"]) {
      expect(readFileSync(join(dir, f), "utf8")).not.toMatch(/rive-host-watch|monitoring\/host-watch/);
    }
  });
});
