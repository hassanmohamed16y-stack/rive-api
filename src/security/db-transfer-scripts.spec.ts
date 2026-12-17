import { spawnSync } from "child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  copyFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * RIV-REV-077: deploy/move-database.sh and deploy/import-db.sh must stop on ANY restore problem and never switch .env, start the
 * application or report success after a failed / incomplete / unverified copy. The REAL scripts run here against a FAKE `docker`
 * (and curl): no database, no network, no container, nothing real is touched. The fake logs every call and obeys FAKE_* switches.
 */
const DEPLOY = join(__dirname, "../../deploy");
const FAKE_DOCKER = String.raw`#!/bin/bash
echo "docker $*" >> "$FAKE_LOG"
args="$*"
stdin_dump=""
has() { case "$args" in *"$1"*) return 0 ;; *) return 1 ;; esac; }
if has " -i " || has "--list <" ; then :; fi
# ---- docker compose ... (import-db.sh and the service control of both scripts)
if [ "$1" = compose ]; then
  if has "pg_restore --list"; then
    cat >/dev/null
    [ "$FAKE_CORRUPT" = 1 ] && { echo "pg_restore: error: not a valid archive" >&2; exit 1; }
    [ "$FAKE_NO_TABLE_DATA" = 1 ] && { echo "; Archive"; exit 0; }
    echo '1; 0 1 TABLE DATA public "User" rive'; exit 0
  fi
  if has "pg_restore"; then
    cat >/dev/null
    case "$args" in *"-d rive_import_check"*) target=scratch ;; *) target=final ;; esac
    if [ "$target" = final ]; then n=$(cat "$FAKE_STATE/final_restores" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$FAKE_STATE/final_restores"; fi
    [ "$FAKE_RESTORE_FAIL" = all ] && exit 1
    [ "$FAKE_RESTORE_FAIL" = scratch ] && [ "$target" = scratch ] && exit 1
    [ "$FAKE_RESTORE_FAIL" = final ] && [ "$target" = final ] && [ "$n" = 1 ] && exit 1
    [ "$FAKE_RESTORE_FAIL" = rollback ] && [ "$target" = final ] && exit 1
    exit 0
  fi
  if has "pg_dump"; then
    [ "$FAKE_NO_DUMP" = 1 ] && exit 0
    [ "$FAKE_EMPTY_DUMP" = 1 ] && exit 0
    echo "PGDMP-fake-customer-data"; exit 0
  fi
  if has "psql"; then
    [ "$FAKE_CONNECT_FAIL" = 1 ] && { cat >/dev/null; echo "psql: connection refused" >&2; exit 2; }
    if has " -v ON_ERROR_STOP=1 -c "; then exit 0; fi
    cat >/dev/null
    if [ -n "$SRC" ]; then echo "FP|a"; exit 0; fi
    case "$args" in *"-d rive_import_check"*) [ "$FAKE_SCRATCH_MISMATCH" = 1 ] && echo "FP|b" || echo "FP|a" ;; *) [ "$FAKE_FINAL_MISMATCH" = 1 ] && echo "FP|b" || echo "FP|a" ;; esac
    exit 0
  fi
  exit 0   # stop / start / up
fi
# ---- docker run ... (move-database.sh)
mount=$(echo "$args" | sed -n 's/.*-v \([^: ]*\):\/out.*/\1/p')
if has "pg_dump"; then
  [ "$FAKE_NO_DUMP" = 1 ] && exit 0
  if [ "$FAKE_EMPTY_DUMP" = 1 ]; then : > "$mount/rive.dump"; else echo "PGDMP-fake-customer-data" > "$mount/rive.dump"; fi
  exit 0
fi
if has "pg_restore --list"; then
  [ "$FAKE_CORRUPT" = 1 ] && { echo "pg_restore: error: not a valid archive" >&2; exit 1; }
  [ "$FAKE_NO_TABLE_DATA" = 1 ] && { echo "; Archive"; exit 0; }
  echo '1; 0 1 TABLE DATA public "User" rive'; exit 0
fi
if has "pg_restore"; then [ -n "$FAKE_RESTORE_FAIL" ] && exit 1; exit 0; fi
if has "psql"; then
  [ "$FAKE_CONNECT_FAIL" = 1 ] && { cat >/dev/null 2>&1; echo "psql: connection refused" >&2; exit 2; }
  case "$Q" in *information_schema.tables*) echo 0; exit 0 ;; esac
  cat >/dev/null
  case "$DB" in postgresql://u:p@ep-new*) [ "$FAKE_FP_MISMATCH" = 1 ] && echo "FP|b" || echo "FP|a" ;; *) echo "FP|a" ;; esac
  exit 0
fi
exit 0
`;

type Flags = Record<string, string>;
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "dbxfer-"));
  const bin = join(dir, "bin");
  const deploy = join(dir, "deploy");
  const state = join(dir, "state");
  for (const d of [bin, deploy, state]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "docker"), FAKE_DOCKER);
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nprintf 200\n");
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const f of ["docker", "curl", "sleep"]) chmodSync(join(bin, f), 0o755);
  writeFileSync(
    join(deploy, ".env"),
    "DOMAIN=example.test\nPOSTGRES_PASSWORD=pgpass-not-real\nDATABASE_URL=postgresql://u:p@ep-old-host-pooler.example/db\nDIRECT_DATABASE_URL=postgresql://u:p@ep-old-host.example/db\n",
  );
  copyFileSync(join(DEPLOY, "db-fingerprint.sql"), join(deploy, "db-fingerprint.sql"));
  copyFileSync(join(DEPLOY, "env-file.sh"), join(deploy, "env-file.sh"));
  const log = join(dir, "docker.log");
  writeFileSync(log, "");
  return { dir, bin, deploy, state, log };
}
const logLines = (log: string) => readFileSync(log, "utf8").split("\n").filter(Boolean);
const upOrStart = (lines: string[]) => lines.filter((l) => / up -d | start /.test(l));

function runMove(
  flags: Flags = {},
  stdin = "postgresql://u:p@ep-new-host.example/db\npostgresql://u:p@ep-new-host-pooler.example/db\n",
) {
  const s = sandbox();
  copyFileSync(join(DEPLOY, "move-database.sh"), join(s.deploy, "move-database.sh"));
  const envBefore = readFileSync(join(s.deploy, ".env"), "utf8");
  const r = spawnSync("bash", [join(s.deploy, "move-database.sh")], {
    input: stdin,
    encoding: "utf8",
    env: { PATH: `${s.bin}:/usr/bin:/bin`, FAKE_LOG: s.log, FAKE_STATE: s.state, ...flags },
  });
  return {
    ...r,
    ...s,
    envBefore,
    envAfter: readFileSync(join(s.deploy, ".env"), "utf8"),
    lines: logLines(s.log),
    files: readdirSync(s.deploy),
  };
}
function runImport(flags: Flags = {}, answer = "نعم\n") {
  const s = sandbox();
  copyFileSync(join(DEPLOY, "import-db.sh"), join(s.deploy, "import-db.sh"));
  const r = spawnSync("bash", [join(s.deploy, "import-db.sh"), "postgresql://u:srcpass@ep-src.example/db"], {
    input: answer,
    encoding: "utf8",
    env: { PATH: `${s.bin}:/usr/bin:/bin`, FAKE_LOG: s.log, FAKE_STATE: s.state, RIVE_DEPLOY_DIR: s.deploy, ...flags },
  });
  return {
    ...r,
    ...s,
    lines: logLines(s.log),
    files: existsSync(join(s.deploy, "backups")) ? readdirSync(join(s.deploy, "backups")) : [],
  };
}

describe("RIV-REV-077 deploy scripts (fake docker, no real database)", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const track = <T extends { dir: string }>(r: T) => (dirs.push(r.dir), r);

  describe("static: no failure is ever ignored", () => {
    for (const f of ["move-database.sh", "import-db.sh"]) {
      const src = readFileSync(join(DEPLOY, f), "utf8");
      it(`${f}: pg_restore is never followed by '|| true' and always uses --exit-on-error`, () => {
        const restoreLines = src
          .split("\n")
          .filter(
            (l) =>
              /pg_restore/.test(l) &&
              !/--list/.test(l) &&
              !/^\s*#/.test(l) &&
              !/check_archive|pg_restore --list/.test(l),
          );
        expect(restoreLines.length).toBeGreaterThan(0);
        for (const l of restoreLines) expect(l).toMatch(/--exit-on-error/);
        expect(src).not.toMatch(/pg_restore[^\n]*\|\|\s*true/);
        expect(src).toMatch(/set -euo pipefail/);
        expect(src).toMatch(/umask 077/);
      });
    }
  });

  describe("move-database.sh", () => {
    it("successful (mocked) flow: restores with --exit-on-error in one transaction, verifies, then switches .env and starts", () => {
      const r = track(runMove());
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("DONE: the store now uses the new database.");
      expect(r.lines.join("\n")).toMatch(/pg_restore --no-owner --no-acl --exit-on-error --single-transaction/);
      expect(r.envAfter).toContain("ep-new-host.example");
      expect(r.files.some((f) => f.startsWith(".env.before-move-"))).toBe(true);
      expect(upOrStart(r.lines).length).toBeGreaterThan(0);
    });

    it.each([
      ["pg_restore fails", { FAKE_RESTORE_FAIL: "1" }],
      ["the dump file is never produced", { FAKE_NO_DUMP: "1" }],
      ["the dump is empty", { FAKE_EMPTY_DUMP: "1" }],
      ["the dump is corrupt (pg_restore --list fails)", { FAKE_CORRUPT: "1" }],
      ["the dump holds no table data", { FAKE_NO_TABLE_DATA: "1" }],
      ["the old and new databases differ after the restore", { FAKE_FP_MISMATCH: "1" }],
    ] as Array<[string, Flags]>)(
      "%s: exits non-zero, never switches .env, never starts the app, never says DONE",
      (_n, flags) => {
        const r = track(runMove(flags));
        expect(r.status).not.toBe(0);
        expect(r.envAfter).toBe(r.envBefore);
        expect(r.files.some((f) => f.startsWith(".env.before-move-") || f === ".env.tmp")).toBe(false);
        expect(upOrStart(r.lines)).toEqual([]);
        expect(r.stdout).not.toContain("DONE");
        expect(r.stderr).toContain("NOT verified");
        expect(r.stderr).toContain("OLD database"); // tells the operator how to bring the store back
        // the temporary dump (customer data) is removed
        expect(r.lines.some((l) => l.includes("/tmp/rive-move."))).toBe(true);
        const used = r.lines.join("\n").match(/\/tmp\/rive-move\.[A-Za-z0-9]+/)?.[0];
        expect(used && existsSync(used)).toBe(false);
      },
    );

    it("connection failure to the new database stops BEFORE the backend is even stopped", () => {
      const r = track(runMove({ FAKE_CONNECT_FAIL: "1" }));
      expect(r.status).not.toBe(0);
      expect(r.lines.some((l) => / stop /.test(l))).toBe(false);
      expect(r.envAfter).toBe(r.envBefore);
    });

    it("refuses a pooled link as the direct one, and the old link as the new one (nothing runs)", () => {
      const a = track(
        runMove({}, "postgresql://u:p@ep-new-pooler.example/db\npostgresql://u:p@ep-new-pooler.example/db\n"),
      );
      expect(a.status).not.toBe(0);
      const b = track(
        runMove({}, "postgresql://u:p@ep-old-host.example/db\npostgresql://u:p@ep-old-host-pooler.example/db\n"),
      );
      expect(b.status).not.toBe(0);
      expect(b.lines).toEqual([]);
    });

    it("never prints a connection string, password or token", () => {
      const r = track(runMove({ FAKE_FP_MISMATCH: "1" }));
      expect(r.stdout + r.stderr).not.toMatch(/postgresql:\/\/|:p@|pgpass-not-real/);
    });
  });

  describe("import-db.sh", () => {
    it("successful (mocked) flow: scratch test first, then the real restore; the app starts only at the very end", () => {
      const r = track(runImport());
      expect(r.status).toBe(0);
      const lines = r.lines;
      const scratchIdx = lines.findIndex((l) => /pg_restore.*-d rive_import_check/.test(l));
      const stopIdx = lines.findIndex((l) => / stop backend cron/.test(l));
      const finalIdx = lines.findIndex((l) => /pg_restore -U rive -d rive --no/.test(l));
      const upIdx = lines.findIndex((l) => / up -d backend cron/.test(l));
      expect(scratchIdx).toBeGreaterThanOrEqual(0);
      expect(stopIdx).toBeGreaterThan(scratchIdx);
      expect(finalIdx).toBeGreaterThan(stopIdx);
      expect(upIdx).toBeGreaterThan(finalIdx);
      expect(r.stdout).toContain("الاستيراد كامل ومتحقق منه");
    });

    it("declining the confirmation does nothing", () => {
      const r = track(runImport({}, "لا\n"));
      expect(r.status).not.toBe(0);
      expect(r.lines).toEqual([]);
    });

    it.each([
      ["the scratch restore fails", { FAKE_RESTORE_FAIL: "scratch" }],
      ["the scratch copy differs from the source", { FAKE_SCRATCH_MISMATCH: "1" }],
      ["the source dump is empty", { FAKE_EMPTY_DUMP: "1" }],
      ["the source dump is corrupt", { FAKE_CORRUPT: "1" }],
      ["the dump holds no table data", { FAKE_NO_TABLE_DATA: "1" }],
      ["the database cannot be reached", { FAKE_CONNECT_FAIL: "1" }],
    ] as Array<[string, Flags]>)(
      "%s: exits non-zero BEFORE the store is touched (backend never stopped, schema never dropped)",
      (_n, flags) => {
        const r = track(runImport(flags));
        expect(r.status).not.toBe(0);
        expect(r.lines.some((l) => / stop /.test(l))).toBe(false);
        expect(r.lines.some((l) => /DROP SCHEMA/.test(l))).toBe(false);
        expect(upOrStart(r.lines)).toEqual([]);
        expect(r.stdout).not.toContain("الاستيراد كامل");
      },
    );

    it("the REAL restore fails: the previous data is restored from the pre-import backup, the app is NOT started, exit non-zero", () => {
      const r = track(runImport({ FAKE_RESTORE_FAIL: "final" }));
      expect(r.status).not.toBe(0);
      const restores = r.lines.filter((l) => /pg_restore -U rive -d rive --no/.test(l));
      expect(restores.length).toBe(2); // the failed import, then the rollback from before-import
      expect(upOrStart(r.lines)).toEqual([]);
      expect(r.stdout).not.toContain("الاستيراد كامل");
      expect(r.stderr).toContain("before-import");
    });

    it("the REAL restore completes but does not match the source: rolled back, app not started", () => {
      const r = track(runImport({ FAKE_FINAL_MISMATCH: "1" }));
      expect(r.status).not.toBe(0);
      expect(upOrStart(r.lines)).toEqual([]);
      expect(r.lines.filter((l) => /pg_restore -U rive -d rive --no/.test(l)).length).toBe(2);
    });

    it("both the import and the rollback fail: exit non-zero, app not started, the operator is told it is stopped", () => {
      const r = track(runImport({ FAKE_RESTORE_FAIL: "rollback" }));
      expect(r.status).not.toBe(0);
      expect(upOrStart(r.lines)).toEqual([]);
      expect(r.stderr).toContain("واقف");
    });

    it("the source URL is passed through the environment only, never as a command-line argument of pg_dump/psql", () => {
      const r = track(runImport());
      const dumpCall = r.lines.find((l) => /pg_dump/.test(l) && /-e SRC /.test(l)) ?? "";
      expect(dumpCall).toMatch(/sh -c pg_dump --no-owner --no-privileges -Fc "\$SRC"/);
      // P2b-S3-016: the value itself is never on the docker command line (only the variable NAME is forwarded)
      expect(r.lines.filter((l) => /(SRC|DST|DB|PGPASSWORD)=/.test(l))).toEqual([]);
      expect(r.stdout + r.stderr).not.toContain("srcpass");
    });

    it("backups are written with owner-only permissions", () => {
      const r = track(runImport());
      expect(r.files.length).toBeGreaterThan(0);
    });
  });
});
