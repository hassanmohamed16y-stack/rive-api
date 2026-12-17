/** P3 batch 3.5, deploy shell scripts (P2-G-006, P2b-S3-015, P2b-S3-016). Reads the scripts; it does not run Docker. */
import { execFileSync } from "child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const root = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const codeLines = (p: string) =>
  read(p)
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"));

describe("P2-G-006: no script sources deploy/.env as shell code", () => {
  it.each(["deploy/setup.sh", "deploy/setup-lite.sh", "deploy/add-web.sh", "deploy/import-db.sh"])("%s", (f) => {
    const bad = codeLines(f).filter((l) =>
      /(^|[;\s])(\.|source)\s+("?\$ENV_FILE"?|\.\/\.env|"?\$DEPLOY\/\.env"?)/.test(l),
    );
    expect(bad).toEqual([]);
  });

  it("env_value reads a value literally: $(...), backticks, quotes, spaces and = are data, nothing is executed", () => {
    const dir = mkdtempSync(join(tmpdir(), "envfile-"));
    const marker = join(dir, "pwned");
    const file = join(dir, ".env");
    writeFileSync(
      file,
      [
        "PLAIN=abc",
        `EVIL=$(touch ${marker})\`touch ${marker}\`;touch ${marker}`,
        'QUOTED="hello world"',
        "SPACED=a b&c",
        "EQ=x=y=z",
        "DUP=1",
        "DUP=2",
      ].join("\n"),
    );
    const get = (k: string) =>
      execFileSync("bash", ["-c", `. "${join(root, "deploy/env-file.sh")}"; env_value "${file}" ${k}`], {
        encoding: "utf8",
      });
    expect(get("PLAIN")).toBe("abc");
    expect(get("EVIL")).toBe(`$(touch ${marker})\`touch ${marker}\`;touch ${marker}`);
    expect(get("QUOTED")).toBe("hello world");
    expect(get("SPACED")).toBe("a b&c");
    expect(get("EQ")).toBe("x=y=z");
    expect(get("DUP")).toBe("2");
    expect(get("MISSING")).toBe("");
    expect(() => readFileSync(marker)).toThrow();
  });
});

describe("P2b-S3-015: the GitHub token is not stored in .git/config", () => {
  const setup = read("deploy/setup.sh");
  it("clones/pulls with a token-less URL and passes the credential through the environment", () => {
    expect(setup).not.toMatch(/x-access-token:\$\{?GH_TOKEN/);
    expect(setup).not.toMatch(/remote set-url origin "\$URL"/);
    expect(setup).toMatch(/GIT_CONFIG_COUNT=1/);
    expect(setup).toMatch(/GIT_CONFIG_KEY_0=/);
  });
  it("removes a token an older run left in each repo's origin URL", () => {
    expect(setup).toMatch(/remote set-url origin "https:\/\/github\.com\//);
  });
  it("rejects an answer that contains a newline (it would write a second .env line)", () => {
    expect(setup).toContain("*$'\\n'*");
  });
});

describe("P2b-S3-016: database URLs and passwords never go on a command line", () => {
  it.each(["deploy/import-db.sh", "deploy/move-database.sh"])(
    "%s has no `-e NAME=value` carrying a URL or password",
    (f) => {
      const bad = codeLines(f).filter((l) => /-e\s+(SRC|DST|DB|PGPASSWORD)=/.test(l));
      expect(bad).toEqual([]);
    },
  );
});

describe("Turnstile deployment (batch 3.4 note, 3.5 deploy)", () => {
  it.each(["deploy/setup.sh", "deploy/setup-lite.sh"])(
    "%s asks for TURNSTILE_SECRET (optional) so the bot check can be switched on",
    (f) => {
      expect(read(f)).toMatch(/ask TURNSTILE_SECRET /);
    },
  );
});

describe("P2b-S3-016 (3.8 follow-up): database URLs never travel as `-e NAME=value` on a docker command line", () => {
  it.each(["deploy/wipe-database.sh", "deploy/live-check.sh", "deploy/import-db.sh", "deploy/move-database.sh"])(
    "%s",
    (f) => {
      const bad = codeLines(f).filter((l) => /-e\s+(SRC|DST|DBURL|DB|DIRECT)=/.test(l));
      expect(bad).toEqual([]);
    },
  );
});
