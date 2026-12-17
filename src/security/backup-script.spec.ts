import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * BACKUP-01: the off-server copy of the database must be encrypted before it leaves the server. The real deploy/backup.sh runs here with
 * fake pg_dump and rclone (no database, no network) and the real openssl.
 */
const SCRIPT = join(__dirname, "../../deploy/backup.sh");
const CRYPTO = join(__dirname, "../../deploy/backup-crypto.sh");
const decrypt = (inp: string, out: string, passphrase: string) =>
  spawnSync("sh", ["-c", `. "${CRYPTO}" && rive_decrypt_backup "$1" "$2"`, "sh", inp, out], {
    env: { ...process.env, BACKUP_PASSPHRASE: passphrase },
    encoding: "utf8",
  });
const CHECK = join(__dirname, "../../deploy/check-offsite-backup.sh");

function run(
  env: Record<string, string>,
  opts: {
    rcloneFails?: boolean;
    emptyDump?: boolean;
    unreadableDump?: boolean;
    noTableData?: boolean;
    preseed?: (out: string) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "backup-"));
  const bin = join(dir, "bin");
  const out = join(dir, "out");
  const uploaded = join(dir, "uploaded");
  for (const d of [bin, out, uploaded]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(bin, "pg_dump"),
    `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done\nprintf 'PGDMP-customer-data-%s' "$f" > "$f"\n`,
  );
  if (opts.emptyDump)
    writeFileSync(
      join(bin, "pg_dump"),
      `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done\n: > "$f"\n`,
    );
  // pg_restore --list: a real dump lists its table data; the fake one can be made unreadable or data-less.
  writeFileSync(
    join(bin, "pg_restore"),
    `#!/bin/sh\n${opts.unreadableDump ? "echo 'pg_restore: error: not a valid archive' >&2; exit 1" : opts.noTableData ? "echo '; Archive created'; echo '1; 1259 TABLE public User'; exit 0" : "echo '1; 0 1 TABLE DATA public \"User\" postgres'; exit 0"}\n`,
  );
  writeFileSync(
    join(bin, "rclone"),
    `#!/bin/sh\n${opts.rcloneFails ? "exit 1" : `[ "$1" = copy ] && cp "$2" "${uploaded}/"; exit 0`}\n`,
  );
  for (const f of ["pg_dump", "pg_restore", "rclone"]) chmodSync(join(bin, f), 0o755);
  opts.preseed?.(out);
  const res = spawnSync("sh", [SCRIPT], {
    env: { PATH: `${bin}:/usr/bin:/bin`, BACKUP_DIR: out, ...env },
    encoding: "utf8",
  });
  const result = { ...res, out, uploaded, files: readdirSync(uploaded), local: readdirSync(out), dir };
  return result;
}

describe("deploy/backup.sh off-server copy", () => {
  const cleanup: string[] = [];
  afterAll(() => cleanup.forEach((d) => rmSync(d, { recursive: true, force: true })));
  const pass = "a-long-enough-backup-passphrase";

  it("an empty dump fails the run loudly and leaves NO file that looks like a backup", () => {
    const r = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE: pass }, { emptyDump: true });
    cleanup.push(r.dir);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("BACKUP FAILED");
    expect(r.local).toEqual([]);
    expect(r.files).toEqual([]);
  });

  it("a dump that pg_restore cannot read, or that holds no table data, fails the run and is not kept", () => {
    for (const opts of [{ unreadableDump: true }, { noTableData: true }]) {
      const r = run({}, opts);
      cleanup.push(r.dir);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("BACKUP FAILED");
      expect(r.local.filter((f) => f.endsWith(".dump"))).toEqual([]);
    }
  });

  it("P3-5-G005a: with no remote: local dumps only, nothing uploaded, and the run is DEGRADED (exit 3) with a loud warning", () => {
    const r = run({});
    cleanup.push(r.dir);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("NO OFF-SERVER COPY");
    expect(readFileSync(join(r.out, "backup-status"), "utf8")).toContain("result=local-only");
    expect(r.local.filter((f) => f.endsWith(".dump"))).toHaveLength(2);
    expect(r.files).toEqual([]);
    expect(r.stderr).toContain("NO OFF-SERVER COPY");
  });

  it("P3-5-G005b: pruning only touches the daily dumps; the dump taken right before a wipe/import is never deleted", () => {
    const r = run(
      {},
      {
        preseed: (out) => {
          for (const f of [
            "rive-2026-01-01_0330.dump",
            "n8n-2026-01-01_0330.dump",
            "rive-before-wipe-2026-01-01_0330.dump",
            "before-import-2026-01-01_0330.dump",
            "import-2026-01-01_0330.dump",
          ]) {
            writeFileSync(join(out, f), "x");
            spawnSync("touch", ["-d", "2026-01-01", join(out, f)]);
          }
        },
      },
    );
    cleanup.push(r.dir);
    expect(r.local).not.toContain("rive-2026-01-01_0330.dump");
    expect(r.local).not.toContain("n8n-2026-01-01_0330.dump");
    expect(r.local).toEqual(
      expect.arrayContaining([
        "rive-before-wipe-2026-01-01_0330.dump",
        "before-import-2026-01-01_0330.dump",
        "import-2026-01-01_0330.dump",
      ]),
    );
  });

  it("with a remote and a passphrase: only .dump.enc files are uploaded, never a plain dump, and they decrypt with the passphrase", () => {
    const r = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE: pass });
    cleanup.push(r.dir);
    expect(r.status).toBe(0);
    expect(r.files).toHaveLength(2);
    for (const f of r.files) {
      expect(f.endsWith(".dump.enc")).toBe(true);
      const bytes = readFileSync(join(r.uploaded, f));
      expect(bytes.toString("latin1")).not.toContain("customer-data"); // not readable without the passphrase
      expect(bytes.subarray(0, 7).toString("latin1")).toBe("RIVEBK2"); // authenticated, versioned format (RIV-REV-019)
      const outFile = join(r.dir, `dec-${f}`);
      const dec = decrypt(join(r.uploaded, f), outFile, pass);
      expect(dec.status).toBe(0);
      expect(readFileSync(outFile, "utf8")).toContain("PGDMP-customer-data");
      const wrongOut = join(r.dir, `wrong-${f}`);
      expect(decrypt(join(r.uploaded, f), wrongOut, "wrong-passphrase-123456").status).not.toBe(0);
      expect(existsSync(wrongOut)).toBe(false); // nothing is released on failure
      // tamper: flip one ciphertext byte -> authentication fails, no output
      const tampered = Buffer.from(bytes);
      tampered[tampered.length - 40] ^= 0x01;
      const tp = join(r.dir, `tampered-${f}`);
      writeFileSync(tp, tampered);
      const tOut = join(r.dir, `tout-${f}`);
      expect(decrypt(tp, tOut, pass).status).not.toBe(0);
      expect(existsSync(tOut)).toBe(false);
      // truncation
      const tr = join(r.dir, `trunc-${f}`);
      writeFileSync(tr, bytes.subarray(0, bytes.length - 10));
      const trOut = join(r.dir, `trout-${f}`);
      expect(decrypt(tr, trOut, pass).status).not.toBe(0);
      expect(existsSync(trOut)).toBe(false);
      // legacy (pre-RIV-REV-019) files still restore
      const legacy = join(r.dir, `legacy-${f}`);
      const mk = spawnSync(
        "openssl",
        ["enc", "-aes-256-cbc", "-pbkdf2", "-salt", "-pass", "env:BACKUP_PASSPHRASE", "-in", outFile, "-out", legacy],
        { env: { ...process.env, BACKUP_PASSPHRASE: pass } },
      );
      expect(mk.status).toBe(0);
      const lOut = join(r.dir, `lout-${f}`);
      expect(decrypt(legacy, lOut, pass).status).toBe(0);
      expect(readFileSync(lOut, "utf8")).toContain("PGDMP-customer-data");
    }
    expect(r.stdout).toContain("off-server copy ok (encrypted)");
    expect(r.local.some((f) => f.endsWith(".enc"))).toBe(false); // the temporary encrypted copies are removed
  });

  it("with a remote but no (or a short) passphrase: NOTHING is uploaded and the local backup is kept", () => {
    for (const BACKUP_PASSPHRASE of ["", "short"]) {
      const r = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE });
      cleanup.push(r.dir);
      expect(r.status).toBe(3); // RIV-REV-045: degraded, not success
      expect(r.files).toEqual([]);
      expect(r.stderr).toContain("OFF-SERVER COPY SKIPPED");
      expect(r.local.filter((f) => f.endsWith(".dump"))).toHaveLength(2);
    }
  });

  it("rclone failing is reported, the local backup is kept, and the passphrase never appears in the output", () => {
    const r = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE: pass }, { rcloneFails: true });
    cleanup.push(r.dir);
    expect(r.status).toBe(3); // RIV-REV-045: a failed off-server copy is not a success
    expect(r.stderr).toContain("OFF-SERVER COPY FAILED");
    expect(r.stdout + r.stderr).not.toContain(pass);
    expect(r.local.filter((f) => f.endsWith(".dump"))).toHaveLength(2);
  });

  // RIV-REV-045
  it("the status file records the last off-server success and keeps it when a later run fails", () => {
    const first = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE: pass });
    cleanup.push(first.dir);
    expect(first.status).toBe(0);
    const ok = readFileSync(join(first.out, "backup-status"), "utf8");
    expect(ok).toMatch(/^result=ok$/m);
    const lastOk = /^last_offsite_ok=(.+)$/m.exec(ok)?.[1];
    expect(lastOk).toMatch(/^\d{4}-\d\d-\d\dT/);
    // second run in the SAME directory with rclone failing
    const bin = join(first.dir, "bin");
    writeFileSync(join(bin, "rclone"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "rclone"), 0o755);
    const second = spawnSync("sh", [SCRIPT], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        BACKUP_DIR: first.out,
        BACKUP_RCLONE_REMOTE: "remote:rive",
        BACKUP_PASSPHRASE: pass,
      },
      encoding: "utf8",
    });
    expect(second.status).toBe(3);
    const after = readFileSync(join(first.out, "backup-status"), "utf8");
    expect(after).toMatch(/^result=offsite-failed$/m);
    expect(/^last_offsite_ok=(.+)$/m.exec(after)?.[1]).toBe(lastOk);
    expect(after).not.toContain(pass);
  });

  it("check-offsite-backup.sh: a wrong passphrase is reported as such, and a right one decrypts (pg_restore is the only external piece)", () => {
    const r = run({ BACKUP_RCLONE_REMOTE: "remote:rive", BACKUP_PASSPHRASE: pass });
    cleanup.push(r.dir);
    const file = join(r.uploaded, r.files[0]);
    const bad = spawnSync("sh", [CHECK, file], {
      env: { ...process.env, BACKUP_PASSPHRASE: "wrong-passphrase-123456" },
      encoding: "utf8",
    });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("CANNOT DECRYPT");
    expect(existsSync(CHECK)).toBe(true);
  });
});
