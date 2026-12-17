import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require("../../scripts/check-env-drift.cjs") as {
  analyze(root: string): string[];
};

const repoRoot = path.resolve(__dirname, "../..");
const KEEP =
  /^(src\/.+\.ts|prisma\/[^/]+|scripts\/[^/]+|deploy\/(docker-compose[^/]*\.yml|setup[^/]*\.sh)|deploy\/n8n\/[^/]+\.cjs|deploy\/n8n-workflows\/.+\.json|docker-compose\.yml|\.env\.example|docs\/ENV_VARIABLES\.md|docs\/[A-Z_a-z-]+\.md|README\.md)$/;

/** A throw-away git repository holding only the files the guard reads. */
function makeSandbox(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-drift-"));
  const tracked = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" })
    .split("\n")
    .filter((f) => f && KEEP.test(f));
  for (const f of tracked) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, f), path.join(dir, f));
  }
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}
const edit = (dir: string, file: string, fn: (s: string) => string) => {
  const p = path.join(dir, file);
  fs.writeFileSync(p, fn(fs.readFileSync(p, "utf8")));
  execFileSync("git", ["add", "-A"], { cwd: dir });
};

describe("configuration drift guard (scripts/check-env-drift.cjs)", () => {
  let dir: string;
  beforeEach(() => {
    dir = makeSandbox();
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("passes on the repository as committed", () => {
    expect(guard.analyze(repoRoot)).toEqual([]);
    expect(guard.analyze(dir)).toEqual([]);
  });

  it("E1: a variable read by new code but not registered fails", () => {
    edit(dir, "src/main.ts", (s) => s + "\nconst _x = process.env.BRAND_NEW_SETTING;\n");
    expect(guard.analyze(dir).join("\n")).toMatch(/E1: BRAND_NEW_SETTING/);
  });

  it("E2: a registered backend variable missing from .env.example fails (the N8N_VERSION case)", () => {
    edit(dir, ".env.example", (s) => s.replace(/^# N8N_VERSION=$/m, ""));
    expect(guard.analyze(dir).join("\n")).toMatch(/E2: N8N_VERSION/);
  });

  it("E3: a variable only in .env.example fails", () => {
    edit(dir, ".env.example", (s) => s + "\nSTALE_THING=1\n");
    expect(guard.analyze(dir).join("\n")).toMatch(/E3: STALE_THING/);
  });

  it("E5: a variable only in compose fails", () => {
    edit(dir, "deploy/docker-compose.yml", (s) =>
      s.replace('N8N_DIAGNOSTICS_ENABLED: "false"', 'N8N_DIAGNOSTICS_ENABLED: "false"\n      SNEAKY: ${SNEAKY_FLAG:-}'),
    );
    expect(guard.analyze(dir).join("\n")).toMatch(/E5: SNEAKY_FLAG/);
  });

  it("E6: a deployed variable the setup template stops writing fails (the AGENT_SERVICE_TOKENS case)", () => {
    for (const f of ["deploy/setup.sh", "deploy/setup-lite.sh"])
      edit(dir, f, (s) => s.replace(/^AGENT_SERVICE_TOKENS=.*$/m, ""));
    expect(guard.analyze(dir).join("\n")).toMatch(/E6: AGENT_SERVICE_TOKENS/);
  });

  it("E6: a compose-required variable no setup script writes fails", () => {
    edit(dir, "deploy/setup-lite.sh", (s) => s.replace(/^N8N_VERSION=$/m, ""));
    expect(guard.analyze(dir).join("\n")).toMatch(/E6: deploy\/docker-compose\.lite\.yml requires \$\{N8N_VERSION\}/);
  });

  it("E4: a registered variable nobody reads fails unless it carries an `unused` reason", () => {
    edit(dir, "scripts/env-registry.json", (s) => {
      const j = JSON.parse(s);
      j.variables.push({
        name: "GHOST_SETTING",
        scope: "backend",
        kind: "optional",
        secret: false,
        purpose: "x",
        example: "",
      });
      return JSON.stringify(j, null, 2);
    });
    edit(dir, ".env.example", (s) => s + "\n# GHOST_SETTING=\n");
    expect(guard.analyze(dir).join("\n")).toMatch(/E4: GHOST_SETTING/);
  });

  it("E7: a hand-edited ENV_VARIABLES.md fails", () => {
    edit(dir, "docs/ENV_VARIABLES.md", (s) => s.replace("JWT_SECRET", "JWT_SECRET_EDITED"));
    expect(guard.analyze(dir).join("\n")).toMatch(/E7:/);
  });

  it("E8: a live doc naming an unregistered variable fails", () => {
    edit(dir, "docs/TELEGRAM.md", (s) => s + "\nSet `TELEGRAM_RETIRED_TOKEN` first.\n");
    expect(guard.analyze(dir).join("\n")).toMatch(/E8: docs\/TELEGRAM\.md names TELEGRAM_RETIRED_TOKEN/);
  });
});
