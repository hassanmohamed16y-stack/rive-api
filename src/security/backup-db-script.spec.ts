import { spawnSync } from "child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * scripts/backup-db.sh (the manual / Neon safety-net dump): an empty, truncated or table-less dump must fail the run and leave no file
 * under the final name. Runs with a fake pg_dump (no database).
 */
const SCRIPT = join(__dirname, "../../scripts/backup-db.sh");

function run(pgDumpBody: string) {
  const dir = mkdtempSync(join(tmpdir(), "backup-db-"));
  const bin = join(dir, "bin");
  const out = join(dir, "out");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pg_dump"), `#!/bin/sh\n${pgDumpBody}\n`);
  chmodSync(join(bin, "pg_dump"), 0o755);
  const res = spawnSync("bash", [SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, DATABASE_URL: "postgresql://u:p@localhost/db", BACKUP_DIR: out },
    encoding: "utf8",
  });
  let files: string[] = [];
  try {
    files = readdirSync(out);
  } catch {
    /* directory not created */
  }
  return { ...res, files, dir };
}

describe("scripts/backup-db.sh", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const check = (r: ReturnType<typeof run>) => {
    dirs.push(r.dir);
    return r;
  };

  it("keeps a complete dump (tables + end marker)", () => {
    const r = check(run(`printf 'CREATE TABLE public."User" (id text);\\n-- PostgreSQL database dump complete\\n'`));
    expect(r.status).toBe(0);
    expect(r.files).toHaveLength(1);
    expect(r.files[0]).toMatch(/\.sql\.gz$/);
  });

  it("an empty dump fails and leaves nothing behind", () => {
    const r = check(run(`:`));
    expect(r.status).not.toBe(0);
    expect(r.files).toEqual([]);
  });

  it("a truncated dump (no end marker) fails and leaves nothing behind", () => {
    const r = check(run(`printf 'CREATE TABLE public."User" (id text);\\n'`));
    expect(r.status).not.toBe(0);
    expect(r.files).toEqual([]);
  });

  it("a dump without tables fails and leaves nothing behind", () => {
    const r = check(run(`printf -- '-- PostgreSQL database dump complete\\n'`));
    expect(r.status).not.toBe(0);
    expect(r.files).toEqual([]);
  });

  it("pg_dump failing fails the run and leaves nothing behind", () => {
    const r = check(run(`echo 'connection refused' >&2; exit 1`));
    expect(r.status).not.toBe(0);
    expect(r.files).toEqual([]);
  });
});
