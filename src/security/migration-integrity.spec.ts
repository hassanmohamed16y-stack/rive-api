/**
 * Migration integrity (campaign 2, F-07). Prisma keeps a checksum of every applied migration; a file edited after it was applied is
 * silently skipped by `migrate deploy` (databases drift) and rejected by `migrate dev`. These tests make a change to an existing migration a
 * visible, deliberate act, keep the one amendment that already happened reproducible, and keep the read-only database report read-only.
 */
import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

const root = path.join(__dirname, "../..");
const sha = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const migrationsDir = path.join(root, "prisma/migrations");
const dirs = fs
  .readdirSync(migrationsDir)
  .filter((d) => fs.existsSync(path.join(migrationsDir, d, "migration.sql")))
  .sort();
const manifest = new Map(
  fs
    .readFileSync(path.join(root, "prisma/migrations.sha256"), "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [hash, name] = l.split(/\s+/);
      return [name, hash] as const;
    }),
);

const THIRD = "20261111000000_return_inspection_refund_link";
const ORIGINAL_THIRD_SHA = "fb91ddd80847e0eda23cc750cb4513b6b558b3090a0bbaee250b161c3cc76d6c";
const AMENDED_THIRD_SHA = "4954c13af6d26c7efcb75118a853b672ed9651be294b824f653a08af86676de9";

describe("migration immutability manifest", () => {
  it("M-01 every migration is listed and no listed migration changed (the checksum Prisma stores)", () => {
    expect(dirs.filter((d) => !manifest.has(d))).toEqual([]); // a new migration must be added to prisma/migrations.sha256
    expect([...manifest.keys()].filter((d) => !dirs.includes(d))).toEqual([]);
    const changed = dirs.filter((d) => sha(path.join(migrationsDir, d, "migration.sql")) !== manifest.get(d));
    expect(changed).toEqual([]);
  });

  it("M-02 the amended third migration is exactly the original plus the documented NOT VALID change, and the original is kept byte for byte", () => {
    const original = path.join(root, "docs/migration-originals", `${THIRD}.original.sql`);
    expect(sha(original)).toBe(ORIGINAL_THIRD_SHA);
    expect(sha(path.join(migrationsDir, THIRD, "migration.sql"))).toBe(AMENDED_THIRD_SHA);
    const strip = (t: string) =>
      t
        .split("\n")
        .filter((l) => !l.startsWith("--"))
        .join("\n")
        .replace(/ NOT VALID;/g, ";");
    const a = strip(fs.readFileSync(path.join(migrationsDir, THIRD, "migration.sql"), "utf8"));
    const o = strip(fs.readFileSync(original, "utf8"));
    // the only differences are the added comment block and "NOT VALID" on the status check; the approved_after_inspection check was already NOT VALID
    expect(a.replace(/\s+/g, " ")).toBe(o.replace(/\s+/g, " "));
  });
});

describe("F-DB-056 the amended migrations keep their originals", () => {
  // These three were edited after their first commit. The first two changes are comments only; the original files are kept byte for byte.
  const ORIGINALS: Array<[string, string]> = [
    ["20261106120000_order_paymob_order_id", "87a4a6b1a519bc2af6a52287ecdec78626bb10b4a26e026fbf99813945787b3f"],
    ["20261106130000_refund_lifecycle", "e33a767e306eb5b35a533b5c5000bc1acea9fa050dcd7f1550e622fc8935b837"],
  ];
  const code = (t: string) =>
    t
      .split("\n")
      .filter((l) => !l.trim().startsWith("--"))
      .join("\n")
      .replace(/\s+/g, " ")
      .trim();

  it.each(ORIGINALS)(
    "M-03 %s: the original is kept byte for byte and the amended file differs only in comments",
    (name, originalSha) => {
      const original = path.join(root, "docs/migration-originals", `${name}.original.sql`);
      expect(sha(original)).toBe(originalSha);
      expect(sha(path.join(migrationsDir, name, "migration.sql"))).not.toBe(originalSha);
      expect(code(fs.readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8"))).toBe(
        code(fs.readFileSync(original, "utf8")),
      );
    },
  );
});

describe("index migrations run outside a transaction", () => {
  it("M-04 every CREATE INDEX CONCURRENTLY migration holds exactly one statement (Prisma wraps a multi-statement file in a transaction)", () => {
    for (const d of dirs) {
      const text = fs.readFileSync(path.join(migrationsDir, d, "migration.sql"), "utf8");
      const body = text
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n");
      if (/CONCURRENTLY/i.test(body))
        expect(
          body
            .split(";")
            .map((x) => x.trim())
            .filter(Boolean),
        ).toHaveLength(1);
    }
  });
});

describe("rollback sources", () => {
  const statements = (f: string) =>
    fs
      .readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.trim() && !l.trim().startsWith("--"))
      .map((l) => l.trim())
      .filter((l) => !/^(BEGIN|COMMIT);$/.test(l))
      .join(" ");

  it("R-01 every migration after the baseline has a rollback in prisma/rollback (the single source of truth), named after it", () => {
    const needs = dirs.filter((d) => d >= "20261106120000");
    for (const d of needs) expect(fs.existsSync(path.join(root, "prisma/rollback", `${d}.down.sql`))).toBe(true);
  });

  it("R-02 the copy kept inside the third migration's folder says exactly what the prisma/rollback file says (it cannot drift)", () => {
    const inFolder = statements(path.join(migrationsDir, THIRD, "rollback.sql"));
    const central = statements(path.join(root, "prisma/rollback", `${THIRD}.down.sql`));
    expect(inFolder).toBe(central);
  });

  it("R-03 every rollback runs in one transaction, resets its migration history row, and warns about data loss or says none is lost", () => {
    for (const f of fs.readdirSync(path.join(root, "prisma/rollback")).filter((x) => x.endsWith(".down.sql"))) {
      const text = fs.readFileSync(path.join(root, "prisma/rollback", f), "utf8");
      expect(text).toMatch(/BEGIN;/);
      expect(text).toMatch(/COMMIT;/);
      expect(text).toMatch(
        new RegExp(`DELETE FROM "_prisma_migrations" WHERE "?migration_name"? = '${f.replace(".down.sql", "")}'`),
      );
      expect(text).toMatch(/Data loss|data loss|Lost/);
    }
  });
});

describe("read-only database reports", () => {
  it("S-01 the preflight / validate / state reports contain only SELECT, \\echo, comments (and VALIDATE for the explicit validate step)", () => {
    const dir = path.join(root, "prisma/preflight");
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql"))) {
      const text = fs.readFileSync(path.join(dir, f), "utf8");
      const code = text
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join("\n");
      const forbidden = /^\s*(insert|update|delete|drop|create|truncate|grant|revoke|comment|copy|vacuum)\b/gim;
      expect(code.match(forbidden)).toBeNull();
      if (!f.endsWith(".validate.sql")) expect(code).not.toMatch(/\balter\s+table\b/i);
    }
  });

  it("S-02 the state report warns that running it against a persistent database needs approval", () => {
    const text = fs.readFileSync(path.join(root, "prisma/preflight/migration-state.readonly.sql"), "utf8");
    expect(text).toContain("DO NOT RUN THIS AGAINST ANY PERSISTENT DATABASE WITHOUT A SEPARATE, EXPLICIT APPROVAL");
    expect(text).toContain(ORIGINAL_THIRD_SHA);
    expect(text).toContain(AMENDED_THIRD_SHA);
  });
});
