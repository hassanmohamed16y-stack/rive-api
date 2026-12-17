import { spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const D = path.join(__dirname, "../../deploy");
let dir: string;
let bin: string;

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).trim();

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rb-"));
  bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  // stub docker: logs one line per call, and for "exec ... psql" echoes the SQL it received plus a fake result row
  fs.writeFileSync(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash\necho "CALL $*" >> "${dir}/docker.log"\nif [[ "$*" == *psql* ]]; then cat >> "${dir}/sql.log"; echo "t f"; fi\n`,
    { mode: 0o755 },
  );
  for (const r of ["rive-backend", "rive-admin", "rive-store"]) {
    const p = path.join(dir, r);
    fs.mkdirSync(p);
    git(p, "init", "-q", "-b", "main");
    git(p, "config", "user.email", "t@example.test");
    git(p, "config", "user.name", "t");
    fs.writeFileSync(path.join(p, "f.txt"), "1");
    git(p, "add", ".");
    git(p, "commit", "-q", "-m", "one");
    fs.writeFileSync(path.join(p, "f.txt"), "2");
    git(p, "commit", "-q", "-am", "two");
  }
  fs.mkdirSync(path.join(dir, "rive-backend", "deploy"));
  fs.writeFileSync(path.join(dir, "rive-backend", "deploy", ".env"), "POSTGRES_PASSWORD=x\n");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, RIVE_BASE: dir });
const rollback = (...a: string[]) =>
  spawnSync("bash", [path.join(D, "rollback.sh"), ...a], { encoding: "utf8", env: env() });
const maint = (...a: string[]) =>
  spawnSync("bash", [path.join(D, "maintenance.sh"), ...a], {
    encoding: "utf8",
    env: { ...env(), RIVE_DEPLOY_DIR: D },
  });

describe("B10 rollback.sh", () => {
  it("RB-1: moves one repo to an earlier commit (detached), rebuilds only that service, leaves the others", () => {
    const first = git(path.join(dir, "rive-store"), "rev-parse", "HEAD~1");
    const r = rollback("rive-store", first);
    expect(r.status).toBe(0);
    expect(git(path.join(dir, "rive-store"), "rev-parse", "HEAD")).toBe(first);
    expect(fs.readFileSync(path.join(dir, "rive-store", "f.txt"), "utf8")).toBe("1");
    expect(fs.readFileSync(path.join(dir, "rive-backend", "f.txt"), "utf8")).toBe("2");
    const log = fs.readFileSync(path.join(dir, "docker.log"), "utf8");
    expect(log).toContain("build store");
    expect(log).not.toContain("build backend");
    expect(r.stdout).toContain("update.sh will refuse");
  });

  it("RB-2: --dry-run changes nothing", () => {
    const head = git(path.join(dir, "rive-admin"), "rev-parse", "HEAD");
    const r = rollback("rive-admin", git(path.join(dir, "rive-admin"), "rev-parse", "HEAD~1"), "--dry-run");
    expect(r.status).toBe(0);
    expect(git(path.join(dir, "rive-admin"), "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(dir, "docker.log"))).toBe(false);
    expect(r.stdout).toContain("DRY-RUN");
  });

  it("RB-3: refuses uncommitted changes, unknown commits, option-looking and unknown repos", () => {
    fs.writeFileSync(path.join(dir, "rive-store", "f.txt"), "dirty");
    expect(rollback("rive-store", "HEAD~1").status).toBe(65);
    git(path.join(dir, "rive-store"), "checkout", "-q", "f.txt");
    expect(rollback("rive-store", "deadbeefdeadbeef").status).toBe(65);
    expect(rollback("rive-store", "--upload-pack=x").status).toBe(64);
    expect(rollback("evil", "HEAD~1").status).toBe(64);
    expect(rollback("rive-store").status).toBe(64);
  });
});

describe("B10 maintenance.sh", () => {
  it("MT-1: on sets both flags to true in one transaction, off sets them to false", () => {
    maint("on");
    maint("off");
    const sql = fs.readFileSync(path.join(dir, "sql.log"), "utf8");
    expect(sql).toMatch(/BEGIN;[\s\S]*"isMaintenanceMode"=true[\s\S]*"maintenanceMode"=true[\s\S]*COMMIT;/);
    expect(sql).toMatch(/"isMaintenanceMode"=false[\s\S]*"maintenanceMode"=false/);
  });

  it("MT-2: status only reads (no UPDATE) and reports the state", () => {
    const r = maint("status");
    expect(r.status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "sql.log"), "utf8")).not.toMatch(/UPDATE|INSERT/);
    expect(r.stdout).toContain("STORE IS IN MAINTENANCE MODE");
  });

  it("MT-3: --sql only prints the statement and never calls docker; bad arguments are refused", () => {
    const r = maint("--sql", "on");
    expect(r.stdout).toContain('"SiteSettings"');
    expect(fs.existsSync(path.join(dir, "docker.log"))).toBe(false);
    expect(maint("explode").status).toBe(64);
    expect(maint().status).toBe(64);
  });
});
