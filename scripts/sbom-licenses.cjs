#!/usr/bin/env node
/**
 * B5: software bill of materials + licence check for the production dependencies.
 *   node scripts/sbom-licenses.cjs                 -> writes sbom.cdx.json (CycloneDX) in the current folder, prints the licence summary
 *   node scripts/sbom-licenses.cjs --from file.json -> only checks an existing CycloneDX file
 * Exit 1 when a production dependency is under a licence that is not allowed (see DENY) and no permissive choice is offered.
 * The SBOM file is NOT committed (it is rebuilt from package-lock.json at any time).
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

// Copyleft that would oblige us to publish our source if we ship or serve it.
const DENY = /(^|[^L])GPL|AGPL|SSPL|BUSL|Commons-Clause/i;
// Packages whose metadata has no licence field but whose upstream licence was checked by a person (see docs/SUPPLY_CHAIN.md).
const REVIEWED = new Map([
  ["pause", "no licence file shipped; upstream states MIT"],
  ["png-js", "LICENSE file in the package is MIT"],
  ["thirty-two", "LICENSE.txt in the package is a BSD-style permissive licence"],
]);

function licenseOf(c) {
  const l = (c.licenses || [])
    .map((x) => (x.license && (x.license.id || x.license.name)) || x.expression)
    .filter(Boolean);
  return l.length ? l.join(" | ") : "UNKNOWN";
}

/** Pure: a licence expression is acceptable when it is not copyleft, or it offers a permissive alternative ("A OR B"). */
function acceptable(expr) {
  if (!DENY.test(expr)) return true;
  return /\bOR\b/i.test(expr) && /\b(MIT|Apache-2\.0|BSD|ISC)\b/.test(expr);
}

function classify(components) {
  const counts = {};
  const denied = [];
  const unknown = [];
  for (const c of components) {
    const lic = licenseOf(c);
    counts[lic] = (counts[lic] || 0) + 1;
    if (lic === "UNKNOWN") {
      if (!REVIEWED.has(c.name)) unknown.push(`${c.name}@${c.version}`);
    } else if (!acceptable(lic)) denied.push(`${c.name}@${c.version} (${lic})`);
  }
  return { counts, denied, unknown };
}

module.exports = { licenseOf, acceptable, classify, REVIEWED };

if (require.main === module) {
  const i = process.argv.indexOf("--from");
  let file = i > 0 ? process.argv[i + 1] : "sbom.cdx.json";
  if (i < 0) {
    execFileSync(
      "npx",
      ["--yes", "@cyclonedx/cyclonedx-npm", "--omit", "dev", "--output-format", "JSON", "--output-file", file],
      { stdio: "inherit" },
    );
  }
  const sbom = JSON.parse(fs.readFileSync(file, "utf8"));
  const r = classify(sbom.components || []);
  console.log(`${(sbom.components || []).length} production components`);
  for (const [k, v] of Object.entries(r.counts).sort((a, b) => b[1] - a[1]))
    console.log(`  ${String(v).padStart(4)}  ${k}`);
  if (r.unknown.length) console.log("UNKNOWN licence (needs a person to check):", r.unknown.join(", "));
  if (r.denied.length) console.log("NOT ALLOWED:", r.denied.join(", "));
  process.exit(r.denied.length || r.unknown.length ? 1 : 0);
}
