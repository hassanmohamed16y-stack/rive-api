import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SCRIPT = path.join(__dirname, "../../deploy/rotate-secret.sh");
const run = (args: string[]) => spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });

describe("B9 deploy/rotate-secret.sh", () => {
  let dir: string;
  let env: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rot-"));
    env = path.join(dir, ".env");
    fs.writeFileSync(
      env,
      "A=1\nJWT_SECRET=old-jwt-value\nINTERNAL_CRON_SECRET=old-cron\nJWT_SECRET_NOTE=keep\nPAYMOB_API_KEY=pm-old\n",
      { mode: 0o600 },
    );
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("RS-1: rotates only the named line, keeps the others and a backup with the old value", () => {
    const r = run(["JWT_SECRET", "--env-file", env]);
    expect(r.status).toBe(0);
    const lines = fs.readFileSync(env, "utf8").split("\n");
    const jwt = lines.find((l) => l.startsWith("JWT_SECRET="))!;
    expect(jwt).not.toContain("old-jwt-value");
    expect(jwt.length).toBeGreaterThan("JWT_SECRET=".length + 40);
    expect(lines).toContain("A=1");
    expect(lines).toContain("INTERNAL_CRON_SECRET=old-cron");
    expect(lines).toContain("JWT_SECRET_NOTE=keep");
    const bak = fs.readdirSync(dir).find((f) => f.includes(".bak-"))!;
    expect(fs.readFileSync(path.join(dir, bak), "utf8")).toContain("JWT_SECRET=old-jwt-value");
    expect(fs.statSync(path.join(dir, bak)).mode & 0o077).toBe(0);
  });

  it("RS-2: the new value is never printed", () => {
    const r = run(["JWT_SECRET", "--env-file", env]);
    const newValue = fs.readFileSync(env, "utf8").match(/^JWT_SECRET=(.*)$/m)![1];
    expect(r.stdout + r.stderr).not.toContain(newValue);
    expect(r.stdout).toContain("restart backend");
  });

  it("RS-3: two rotations give two different values", () => {
    run(["INTERNAL_CRON_SECRET", "--env-file", env]);
    const first = fs.readFileSync(env, "utf8").match(/^INTERNAL_CRON_SECRET=(.*)$/m)![1];
    run(["INTERNAL_CRON_SECRET", "--env-file", env]);
    const second = fs.readFileSync(env, "utf8").match(/^INTERNAL_CRON_SECRET=(.*)$/m)![1];
    expect(first).not.toBe(second);
    expect(second).not.toBe("old-cron");
  });

  it("RS-4: provider keys and risky keys are refused and the file is untouched", () => {
    const before = fs.readFileSync(env, "utf8");
    for (const n of ["PAYMOB_API_KEY", "N8N_ENCRYPTION_KEY", "TWO_FACTOR_ENCRYPTION_KEY", "POSTGRES_PASSWORD"]) {
      const r = run([n, "--env-file", env]);
      expect(r.status).toBe(3);
    }
    expect(fs.readFileSync(env, "utf8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual([".env"]);
  });

  it("RS-5: unknown names, bad names and a secret that is not set are refused", () => {
    expect(run(["NOT_A_SECRET", "--env-file", env]).status).toBe(64);
    expect(run(["jwt;rm", "--env-file", env]).status).toBe(64);
    expect(run(["META_VERIFY_TOKEN", "--env-file", env]).status).toBe(65);
    expect(run(["JWT_SECRET", "--env-file", path.join(dir, "missing")]).status).toBe(66);
  });

  it("RS-6: --list names every rotatable and every manual secret", () => {
    const r = run(["--list"]);
    for (const n of ["JWT_SECRET", "BOSTA_WEBHOOK_SECRET", "N8N_ENCRYPTION_KEY", "PAYMOB_HMAC_SECRET"])
      expect(r.stdout).toContain(n);
  });

  it("RS-7: every secret in the env registry is either rotatable here, manual here, or knowingly left out", () => {
    const reg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../scripts/env-registry.json"), "utf8"))
      .variables as {
      name: string;
      secret?: boolean;
    }[];
    const listed = run(["--list"]).stdout;
    const outOfScope = new Set([
      "AGENT_SERVICE_TOKEN",
      "AGENT_SERVICE_TOKENS",
      "CLOUDINARY_API_KEY",
      "DATABASE_URL",
      "DIRECT_DATABASE_URL",
      "GOOGLE_SERVICE_ACCOUNT",
      "GOOGLE_SERVICE_ACCOUNT_JSON",
      "NEON_API_KEY",
      "SENTRY_DSN",
      "WEB_PUSH_PRIVATE_KEY",
      "WHATSAPP_TOKEN",
    ]);
    const missing = reg
      .filter((v) => v.secret && !listed.includes(v.name) && !outOfScope.has(v.name))
      .map((v) => v.name);
    expect(missing).toEqual([]);
  });
});
