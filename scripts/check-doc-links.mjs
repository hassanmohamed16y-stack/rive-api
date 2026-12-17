// Fails when a tracked Markdown file links to a file that does not exist, or when any tracked text file
// names a path under the docs folder that does not exist. Run: node scripts/check-doc-links.mjs  (npm run check:docs)
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
const textExt = /\.(md|ts|js|cjs|mjs|sh|yml|yaml|sql|prisma|json|example)$/;
const problems = [];

for (const f of files) {
  if (!textExt.test(f) && !f.endsWith(".env.example")) continue;
  if (
    f === "package-lock.json" ||
    f === "openapi.json" ||
    f.startsWith("contracts/") ||
    f.startsWith("docs/migration-originals/")
  )
    continue;
  const abs = join(root, f);
  if (!existsSync(abs)) continue;
  const text = readFileSync(abs, "utf8");

  if (f.endsWith(".md")) {
    // Inline Markdown links: [text](target). External URLs and pure anchors are not checked.
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      let target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      target = target.split("#")[0];
      if (!target) continue;
      const resolved = target.startsWith("/") ? join(root, target) : resolve(dirname(abs), target);
      if (!existsSync(resolved)) problems.push(`${f}: broken link -> ${m[1]}`);
    }
  }

  if (f.startsWith("docs/archive/")) continue; // historical text may name files that moved or live in other repositories
  // Any mention of a docs/ markdown file by path must point at a file that exists.
  for (const m of text.matchAll(/(?<![\w./-])docs\/([A-Za-z0-9_./-]+\.md)\b/g)) {
    if (!existsSync(join(root, "docs", m[1]))) problems.push(`${f}: mentions missing docs/${m[1]}`);
  }
}

if (problems.length) {
  console.error(problems.join("\n"));
  console.error(`\n${problems.length} documentation reference problem(s).`);
  process.exit(1);
}
console.log(`docs links OK (${files.length} tracked files scanned)`);
