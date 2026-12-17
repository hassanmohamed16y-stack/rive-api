#!/usr/bin/env node
/**
 * B6: static review of the admin audit trail. For every mutating route (POST/PUT/PATCH/DELETE) that needs an admin permission,
 * finds the service method it calls and checks whether that method (or a helper it calls in the same file) writes to the audit log.
 * It is a REVIEW AID, not proof: a method can audit through a helper in another file, and an audit call proves nothing about its content.
 *   node scripts/audit-coverage.cjs          -> prints the table, exit 0
 *   node scripts/audit-coverage.cjs --check  -> exit 1 when a route is neither audited nor listed in scripts/audit-coverage.exempt.json
 */
const fs = require("node:fs");
const path = require("node:path");

const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));

/** Pure: text of a method body inside a service file (balanced braces). */
function methodBody(src, name) {
  const re = new RegExp(`^[ \\t]*(?:(?:private|public|protected|static|async)\\s+)*${name}\\s*[(<]`, "gm");
  let m;
  while ((m = re.exec(src))) {
    // the body starts at the first "{" that follows the closing ")" of the parameter list (type literals inside it are skipped)
    let i = src.indexOf("(", m.index);
    let p = 0;
    for (; i < src.length; i++) {
      if (src[i] === "(") p++;
      else if (src[i] === ")" && --p === 0) break;
    }
    const open = src.indexOf("{", i);
    if (open < 0) continue;
    if (/;/.test(src.slice(i, open))) continue;
    let depth = 0;
    for (let i = open; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}" && --depth === 0) return src.slice(open, i + 1);
    }
  }
  return null;
}

/** Pure: does this method body write an audit entry, directly or through a same-file helper (one level)? */
function audits(src, body, seen = new Set()) {
  if (!body) return false;
  if (/audit/i.test(body)) return true;
  for (const h of body.matchAll(/this\.(\w+)\(/g)) {
    if (seen.has(h[1])) continue;
    seen.add(h[1]);
    if (audits(src, methodBody(src, h[1]), seen)) return true;
  }
  return false;
}

function review(root = "src") {
  const files = walk(root);
  const rows = [];
  for (const c of files.filter((f) => /\.controller\.ts$/.test(f))) {
    const t = fs.readFileSync(c, "utf8");
    const dir = path.dirname(c);
    const services = files
      .filter((f) => path.dirname(f) === dir && /\.service\.ts$/.test(f))
      .map((f) => [f, fs.readFileSync(f, "utf8")]);
    // a controller may use a service from another folder (payments): look there when its own folder has no such method
    const others = files
      .filter((f) => /\.service\.ts$/.test(f) && path.dirname(f) !== dir)
      .map((f) => [f, fs.readFileSync(f, "utf8")]);
    const re = /@(Post|Put|Patch|Delete)\(([^)]*)\)/g;
    let m;
    while ((m = re.exec(t))) {
      const verb = m;
      const next = /\n  (?:public\s+|private\s+)?(?:async\s+)?(\w+)\s*[(<]/g;
      next.lastIndex = m.index;
      const h = next.exec(t);
      if (!h) continue;
      m = { index: h.index, 0: h[0], 2: h[1], 1: "" };
      const handlerStart = m.index + m[0].length;
      re.lastIndex = Math.max(re.lastIndex, handlerStart);
      const handler = t.slice(handlerStart, handlerStart + 900);
      const call = handler.match(/this\.(\w+)\.(\w+)\(/);
      let audited = /audit/i.test(handler.split(/\n  (?:@|async |[a-z]+\()/)[0]);
      let where = "-";
      if (call) {
        for (const [f, src] of services.concat(others)) {
          const body = methodBody(src, call[2]);
          if (body) {
            where = path.basename(f) + "#" + call[2];
            audited = audited || audits(src, body);
            break;
          }
        }
      }
      rows.push({
        controller: path.relative(root, c),
        route: `${verb[1].toUpperCase()} ${verb[2].replace(/['"]/g, "") || "/"}`,
        handler: m[2],
        where,
        audited,
      });
    }
  }
  return rows;
}

module.exports = { methodBody, audits, review };

if (require.main === module) {
  const rows = review();
  const exemptFile = path.join(__dirname, "audit-coverage.exempt.json");
  const exempt = fs.existsSync(exemptFile) ? JSON.parse(fs.readFileSync(exemptFile, "utf8")) : {};
  const missing = rows.filter((r) => !r.audited && !exempt[`${r.controller}:${r.handler}`]);
  for (const r of rows)
    console.log(
      `${r.audited ? "AUDIT" : exempt[`${r.controller}:${r.handler}`] ? "EXEMPT" : "NONE "}  ${r.controller} ${r.route} ${r.handler} -> ${r.where}`,
    );
  console.log(
    `${rows.length} mutating routes, ${rows.filter((r) => r.audited).length} audited, ${missing.length} not audited and not exempt`,
  );
  if (process.argv.includes("--check") && missing.length) process.exit(1);
}
