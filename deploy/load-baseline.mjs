// Capacity baseline against a LOCAL stack (never point this at a real site). Needs: npm i autocannon (outside the repo).
//   NODE_PATH=<dir with node_modules/autocannon> RIVE_LOCAL_DOMAIN=rive.test node deploy/load-baseline.mjs
// Each scenario runs for DURATION seconds with CONNS connections. Output is one JSON line per scenario (no secrets, no response bodies).
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
const require = createRequire(import.meta.url);
const autocannon = require("autocannon");
const D = process.env.RIVE_LOCAL_DOMAIN || "rive.test";
const DURATION = Number(process.env.DURATION || 20);
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const scenarios = [
  { name: "store home (Next, cached)", url: `https://${D}/`, c: 20 },
  { name: "store shop list", url: `https://${D}/shop`, c: 20 },
  { name: "api products list (via Caddy, one address)", url: `https://api.${D}/api/v1/products?limit=12`, c: 10 },
  { name: "api live probe (via Caddy)", url: `https://api.${D}/api/v1/health/live`, c: 20 },
  { name: "store home 100 connections", url: `https://${D}/`, c: 100 },
];
const stats = () =>
  execSync("docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} mem={{.MemUsage}}'", { encoding: "utf8" })
    .trim()
    .split("\n")
    .join("; ");
for (const s of scenarios) {
  const r = await autocannon({ url: s.url, connections: s.c, duration: DURATION, timeout: 15 });
  console.log(
    JSON.stringify({
      scenario: s.name,
      connections: s.c,
      reqPerSec: Math.round(r.requests.average),
      latencyMs: { p50: r.latency.p50, p97_5: r.latency.p97_5, p99: r.latency.p99, max: r.latency.max },
      status: { "2xx": r["2xx"], non2xx: r.non2xx, 429: r.statusCodeStats?.["429"]?.count ?? 0 },
      errors: r.errors,
      timeouts: r.timeouts,
      docker: stats(),
    }),
  );
}
