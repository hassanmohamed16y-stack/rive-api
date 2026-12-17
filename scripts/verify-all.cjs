#!/usr/bin/env node
// One command that runs every local check and prints a summary. Usage: npm run verify:all [-- --keep-going]
// By default it stops at the first failure; --keep-going runs everything and lists all failures.
const { spawnSync } = require("child_process");
const keepGoing = process.argv.includes("--keep-going");
const STEPS = [
  ["format", "npm run format:check"],
  ["types", "npm run typecheck"],
  ["lint", "npm run lint"],
  ["build", "npm run build"],
  ["env registry / docs drift", "npm run check:env"],
  ["doc links", "npm run check:docs"],
  ["tests (incl. contract, route-protection, throttle, permission guards)", "npm test"],
];
const results = [];
for (const [name, cmd] of STEPS) {
  const t0 = Date.now();
  console.log("\n==> " + name + "  (" + cmd + ")");
  const r = spawnSync(cmd, { shell: true, stdio: "inherit" });
  const ok = r.status === 0;
  results.push({ name, ok, secs: Math.round((Date.now() - t0) / 1000) });
  if (!ok && !keepGoing) break;
}
console.log("\n==== verify:all summary ====");
for (const r of results) console.log((r.ok ? "PASS " : "FAIL ") + r.name + " (" + r.secs + "s)");
const skipped = STEPS.length - results.length;
if (skipped) console.log("NOT RUN: " + skipped + " step(s) after the first failure");
const failed = results.filter((r) => !r.ok).length;
console.log(failed || skipped ? "RESULT: FAILED" : "RESULT: ALL " + results.length + " STEPS PASSED");
process.exit(failed || skipped ? 1 : 0);
