/**
 * P3 batch 3.5 (CI / deploy files). These tests READ the repository's workflow and deploy files, so a regression in
 * them (a secret back at job level, a second Postgres major, a silent daily failure) fails the suite.
 */
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const lines = (p: string) => read(p).split("\n");

describe("P2b-S3-003: dumps and backups are never committed", () => {
  const ignore = read(".gitignore")
    .split("\n")
    .map((l) => l.trim());
  it.each(["backups/", "*.dump*", "*.sql.gz"])("ignores %s", (pattern) => {
    expect(ignore).toContain(pattern);
  });
  it("has no auto-save script that runs `git add .`", () => {
    expect(existsSync(join(root, "scripts/auto-save.sh"))).toBe(false);
  });
});

describe("P2b-S3-004: production-database workflows", () => {
  const files = [
    ".github/workflows/migrate-production.yml",
    ".github/workflows/setup-new-database.yml",
    ".github/workflows/add-governorates.yml",
  ];
  it.each(files)("%s uses a protected environment, step-level secrets, and no install scripts", (f) => {
    const text = read(f);
    expect(text).toMatch(/^\s{4}environment:\s*production\s*$/m);
    expect(text).toMatch(/npm ci --ignore-scripts/);
    expect(text).not.toMatch(/run:\s*npm ci\s*$/m);
    // No secret at JOB level: the only `env:` block at 4-space indent may not hold a secret.
    const jobEnv = text.match(/^ {4}env:\n((?: {6}.*\n)+)/m);
    expect(jobEnv?.[1] ?? "").not.toMatch(/secrets\./);
    // The step that uses the database URL is the one that declares it.
    expect(text).toMatch(/env:\n\s+DATABASE_URL: \$\{\{ secrets\.PRODUCTION_DATABASE_URL \}\}/);
  });
});

describe("P2-G-004: scheduled workflows never fail silently every day", () => {
  it("telegram-daily-report has no schedule (the VPS cron container sends it; Caddy blocks /internal from GitHub)", () => {
    expect(read(".github/workflows/telegram-daily-report.yml")).not.toMatch(/^\s*schedule:/m);
  });
  it.each([".github/workflows/backup-database.yml", ".github/workflows/restore-drill.yml"])(
    "%s skips with a visible warning on schedule when its target is not configured",
    (f) => {
      const text = read(f);
      expect(text).toContain("::warning::");
      expect(text).toMatch(/skip=true/);
    },
  );
});

describe("P2-G-002 + P2b-S3-006: one Postgres major (16) everywhere", () => {
  const targets = [
    ...readdirSync(join(root, ".github/workflows")).map((f) => `.github/workflows/${f}`),
    "docker-compose.yml",
    "deploy/docker-compose.yml",
    "deploy/docker-compose.lite.yml",
    "deploy/docker-compose.web.yml",
    "deploy/wipe-database.sh",
    "deploy/live-check.sh",
    "deploy/import-db.sh",
    "deploy/move-database.sh",
  ];
  it.each(targets)("%s", (f) => {
    if (!existsSync(join(root, f))) return;
    const majors = [...read(f).matchAll(/postgres:(\d{1,2})(?!\d)(?=[-\s"']|$)/gm)].map((m) => m[1]);
    expect(majors.filter((m) => m !== "16")).toEqual([]);
  });
  it("documents that an existing data directory of another major cannot start", () => {
    expect(read("deploy/README.md")).toMatch(/Postgres 16/);
  });
  void lines;
});

describe("P3-5-G003 every GitHub Action is pinned to a full commit SHA", () => {
  const PINNED: Record<string, string> = {
    "actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "actions/setup-node": "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0",
    "actions/upload-artifact": "cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2",
  };
  const uses = readdirSync(join(root, ".github/workflows")).flatMap((f) =>
    read(`.github/workflows/${f}`)
      .split("\n")
      .filter((l) => /^\s*(-\s+)?uses:/.test(l))
      .map((l) => ({ f, l: l.replace(/^\s*(-\s+)?uses:\s*/, "").trim() })),
  );

  it("P3-5-G003a: no `uses:` references a moving tag or branch", () => {
    expect(uses.length).toBeGreaterThan(0);
    const bad = uses.filter(({ l }) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+$/.test(l));
    expect(bad).toEqual([]);
  });

  it("P3-5-G003b: the SHAs are exactly the ones verified against the upstream tags", () => {
    for (const { l } of uses) {
      const [name, rest] = l.split("@");
      expect(PINNED[name]).toBeDefined();
      expect(rest).toBe(PINNED[name]);
    }
  });
});
