import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

/**
 * OPS-02: the scheduled jobs used `curl ... >/dev/null 2>&1`, so a failing job left no trace.
 * deploy/cron-job.sh runs the real script with a fake `curl` first on PATH (no network).
 */
const SCRIPT = join(__dirname, "../../deploy/cron-job.sh");

function run(opts: { backendCode: string; telegram?: boolean; telegramOk?: boolean; preStamp?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "cronjob-"));
  const calls = join(dir, "calls.log");
  const fake = join(dir, "curl");
  writeFileSync(
    fake,
    `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in
  *api.telegram.org*) [ "${opts.telegramOk === false ? "no" : "yes"}" = yes ] && exit 0 || exit 22 ;;
esac
# the backend call: print the status code asked for with -w
printf '%s' "${opts.backendCode}"
[ "${opts.backendCode}" = "000" ] && echo "curl: (7) Failed to connect" >&2
exit 0
`,
  );
  chmodSync(fake, 0o755);
  if (opts.preStamp !== undefined) {
    const stamp = join(dir, "cron-alerted-job1");
    writeFileSync(stamp, "");
    const t = new Date(Date.now() - opts.preStamp * 60_000);
    utimesSync(stamp, t, t);
  }
  const res = spawnSync("sh", [SCRIPT, "job1", "30", "/api/v1/internal/job1"], {
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      CRON_STATE_DIR: dir,
      INTERNAL_CRON_SECRET: "super-secret-cron-value",
      ...(opts.telegram ? { TELEGRAM_BOT_TOKEN: "123:tg-token-value", TELEGRAM_OWNER_CHAT_ID: "-100555" } : {}),
    },
    encoding: "utf8",
  });
  const log = existsSync(calls) ? readFileSync(calls, "utf8") : "";
  const telegramCalls = log.split("\n").filter((l) => l.includes("api.telegram.org")).length;
  rmSync(dir, { recursive: true, force: true });
  return { ...res, telegramCalls, log };
}

describe("deploy/cron-job.sh", () => {
  it("success (2xx): exit 0 and silent", () => {
    const r = run({ backendCode: "200", telegram: true });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.telegramCalls).toBe(0);
  });

  it("HTTP 500: exit 1 and one visible log line with the job name and status", () => {
    const r = run({ backendCode: "500" });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/CRON FAILED job=job1 http=500/);
    expect(r.telegramCalls).toBe(0); // not configured: log line only
  });

  it("backend unreachable (000): reported as a failure too", () => {
    const r = run({ backendCode: "000" });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/CRON FAILED job=job1 http=000/);
  });

  it("sends the owner one Telegram message when configured", () => {
    const r = run({ backendCode: "503", telegram: true });
    expect(r.status).toBe(1);
    expect(r.telegramCalls).toBe(1);
  });

  it("does not repeat the Telegram message within the hour, but does after it", () => {
    expect(run({ backendCode: "503", telegram: true, preStamp: 5 }).telegramCalls).toBe(0);
    expect(run({ backendCode: "503", telegram: true, preStamp: 90 }).telegramCalls).toBe(1);
  });

  it("a Telegram failure is not remembered (the next failure tries again) and never changes the exit code", () => {
    const r = run({ backendCode: "500", telegram: true, telegramOk: false });
    expect(r.status).toBe(1);
    expect(r.telegramCalls).toBe(1);
  });

  it("never prints the cron secret or the Telegram token", () => {
    const r = run({ backendCode: "500", telegram: true });
    expect(r.stdout + r.stderr).not.toContain("super-secret-cron-value");
    expect(r.stdout + r.stderr).not.toContain("tg-token-value");
  });
});
