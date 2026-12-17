import * as fs from "fs";
import * as path from "path";

/** RIV-REV-020: the production wipe workflow must stay disabled and free of destructive SQL. */
describe("wipe-database workflow is fail-closed", () => {
  const file = path.join(__dirname, "../../.github/workflows/wipe-database.yml");
  const text = fs.readFileSync(file, "utf8");
  const code = text
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

  it("its job can never run (if: false)", () => {
    expect(code).toMatch(/if:\s*\$\{\{\s*false\s*\}\}/);
    expect(code).not.toMatch(/inputs\.confirm\s*==/);
  });

  it("contains no destructive SQL and no step that reaches the database with a production secret", () => {
    expect(code).not.toMatch(/DROP\s+(SCHEMA|DATABASE|TABLE)/i);
    expect(code).not.toMatch(/TRUNCATE/i);
    expect(code).not.toMatch(/prisma\s+migrate\s+(reset|deploy)/i);
    expect(code).not.toMatch(/pg_dump|psql/);
  });

  it("the policy that gates any future wipe exists and names the required controls", () => {
    const policy = fs.readFileSync(path.join(__dirname, "../../docs/WIPE_DATABASE_POLICY.md"), "utf8");
    for (const needle of [
      "protected GitHub Environment",
      "required reviewers",
      "full restore drill",
      "separate, explicit, written approval",
    ]) {
      expect(policy).toContain(needle);
    }
  });
});
