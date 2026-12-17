import { readFileSync } from "fs";
import { join } from "path";

/** RIV-REV-078: one authoritative scheduler (the VPS cron container); the GitHub workflow is manual-only and bounded. */
const root = join(__dirname, "..", "..");
const workflow = readFileSync(join(root, ".github", "workflows", "expire-reservations.yml"), "utf8");

describe("expire-reservations workflow (RIV-REV-078)", () => {
  it("has no schedule trigger (workflow_dispatch only)", () => {
    expect(workflow).not.toMatch(/^\s*schedule:/m);
    expect(workflow).not.toMatch(/^\s*-\s*cron:/m);
    expect(workflow).toMatch(/^on:\s*\n\s*workflow_dispatch:/m);
  });
  it("has a job-level timeout and bounded curl calls", () => {
    expect(workflow).toMatch(/^\s{4}timeout-minutes:\s*\d+/m);
    const curls = workflow.split("curl ").slice(1);
    expect(curls.length).toBeGreaterThanOrEqual(2);
    for (const c of curls) {
      expect(c).toContain("--connect-timeout");
      expect(c).toContain("--max-time");
    }
  });
  it("keeps the internal secret header and never prints secrets", () => {
    expect(workflow).toContain("x-internal-cron-secret");
    expect(workflow).not.toMatch(/echo[^\n]*\$\{?(INTERNAL_CRON_SECRET|API_BASE_URL)/);
  });
  it("the cron container remains the scheduler and Caddy keeps /api/v1/internal/* private", () => {
    for (const f of ["docker-compose.lite.yml", "docker-compose.yml"]) {
      expect(readFileSync(join(root, "deploy", f), "utf8")).toContain("cron-job.sh expire-reservations");
    }
    for (const f of ["Caddyfile.lite", "Caddyfile.web"]) {
      const c = readFileSync(join(root, "deploy", f), "utf8");
      expect(c).toContain("path /api/v1/internal/*");
      expect(c).toMatch(/respond @internal 404/);
    }
  });
});
