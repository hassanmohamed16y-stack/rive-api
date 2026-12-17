#!/usr/bin/env node
/**
 * B5: one report for the three repositories (SBOM, licence check, dependency audit). Offline-friendly: needs the three checkouts
 * with `npm ci` done, and network only for `npm audit` and the first `npx @cyclonedx/cyclonedx-npm`.
 *   node scripts/supply-chain-report.cjs [backendDir adminDir storeDir]     (defaults: ../rive-api ../rive-dashboard ../rive-storefront)
 * Writes docs/supply-chain/REPORT.md (counts and package names only, no secrets) and docs/supply-chain/sbom-<repo>.cdx.json.
 * Exit 1 when a production dependency has a licence that is not allowed, or an unreviewed unknown licence.
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { classify } = require("./sbom-licenses.cjs");

const root = path.join(__dirname, "..");
const args = process.argv.slice(2);
const repos = (args.length ? args : ["../rive-api", "../rive-dashboard", "../rive-storefront"]).map((d) =>
  path.resolve(root, d),
);
const outDir = path.join(root, "docs", "supply-chain");
fs.mkdirSync(outDir, { recursive: true });

function audit(dir, prodOnly) {
  let out;
  try {
    out = execFileSync("npm", ["audit", "--json", ...(prodOnly ? ["--omit=dev"] : [])], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (e) {
    out = e.stdout; // npm audit exits 1 when it finds something
  }
  const j = JSON.parse(out);
  const rows = Object.entries(j.vulnerabilities || {}).map(([name, v]) => ({
    name,
    severity: v.severity,
    direct: v.isDirect,
    fix:
      v.fixAvailable === true
        ? "yes"
        : v.fixAvailable === false
          ? "no"
          : `${v.fixAvailable.name}@${v.fixAvailable.version}${v.fixAvailable.isSemVerMajor ? " (major)" : ""}`,
  }));
  return { counts: j.metadata.vulnerabilities, rows };
}

let failed = false;
const lines = [];
lines.push(
  "# Supply chain report (generated)",
  "",
  `Generated ${new Date().toISOString().slice(0, 10)} by \`node scripts/supply-chain-report.cjs\`. Do not edit by hand; regenerate. Counts and package names only.`,
  "",
);
for (const dir of repos) {
  const name = path.basename(dir).replace(/-2$/, "");
  const sbom = path.join(outDir, `sbom-${name}.cdx.json`);
  execFileSync(
    "npx",
    ["--yes", "@cyclonedx/cyclonedx-npm", "--omit", "dev", "--output-format", "JSON", "--output-file", sbom],
    { cwd: dir, stdio: "ignore" },
  );
  const data = JSON.parse(fs.readFileSync(sbom, "utf8"));
  const comps = data.components || [];
  const r = classify(comps);
  if (r.denied.length || r.unknown.length) failed = true;
  const prod = audit(dir, true);
  const all = audit(dir, false);
  lines.push(`## ${name}`, "", `- Production components in the SBOM: **${comps.length}** (\`sbom-${name}.cdx.json\`)`);
  lines.push(
    `- Licences: ${Object.entries(r.counts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k} ${v}`)
      .join(", ")}`,
  );
  lines.push(
    `- Not allowed: ${r.denied.length ? r.denied.join(", ") : "none"}; unknown and unreviewed: ${r.unknown.length ? r.unknown.join(", ") : "none"}`,
  );
  lines.push(`- \`npm audit\` production dependencies: ${JSON.stringify(prod.counts)}`);
  lines.push(`- \`npm audit\` all dependencies (dev tools included): ${JSON.stringify(all.counts)}`);
  const notable = all.rows.filter(
    (x) => x.severity === "critical" || x.severity === "high" || prod.rows.some((p) => p.name === x.name),
  );
  if (notable.length) {
    lines.push("", "| Package | Severity | Direct | Fix available | In production tree |", "|---|---|---|---|---|");
    for (const x of notable)
      lines.push(
        `| ${x.name} | ${x.severity} | ${x.direct ? "yes" : "no"} | ${x.fix} | ${prod.rows.some((p) => p.name === x.name) ? "yes" : "no"} |`,
      );
  }
  lines.push("");
}
fs.writeFileSync(path.join(outDir, "REPORT.md"), lines.join("\n") + "\n");
console.log(`wrote ${path.join(outDir, "REPORT.md")}`);
process.exit(failed ? 1 : 0);
