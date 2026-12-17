/** P3 batch 3.8, 2c-M-01: validate the NOT VALID return CHECK constraints safely. Reads the SQL; no database here. */
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..", "..");
const NAME = "20261215000000_validate_return_constraints";
const sql = readFileSync(join(root, "prisma/migrations", NAME, "migration.sql"), "utf8");
const code = sql
  .split("\n")
  .filter((l) => !l.trim().startsWith("--"))
  .join("\n");

describe("2c-M-01 validate return constraints", () => {
  it("validates each constraint only when it is still NOT VALID and no row violates it", () => {
    for (const c of ["ReturnRequest_status_check", "ReturnRequest_approved_after_inspection"]) {
      expect(code).toContain(`conname = '${c}' AND NOT convalidated`);
      expect(code).toContain(`VALIDATE CONSTRAINT "${c}"`);
    }
    expect((code.match(/IF NOT EXISTS \(\s*SELECT 1 FROM "ReturnRequest"/g) ?? []).length).toBe(2);
    expect(code).toContain("RAISE NOTICE");
  });

  it("never changes or deletes data", () => {
    expect(code).not.toMatch(/\b(DELETE|UPDATE|DROP|TRUNCATE|INSERT)\b/i);
  });

  it("has a rollback and a manifest entry", () => {
    expect(readFileSync(join(root, "prisma/rollback", `${NAME}.down.sql`), "utf8")).toContain("NOT VALID");
    expect(readFileSync(join(root, "prisma/migrations.sha256"), "utf8")).toContain(NAME);
  });
});
