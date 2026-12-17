#!/usr/bin/env node
/**
 * Generates contracts/api-routes.contract.json from THIS backend's source (controllers + DTOs): the artifact the Admin dashboard's
 * e2e/contract.json must be a byte-for-byte copy of. src/common/openapi/api-routes.contract.spec.ts fails when the committed artifact is stale.
 * Usage: npm run export:contracts      (or: node scripts/generate-api-contract.cjs [backendDir] [--out file])
 * The contract lists, per route, which body/query keys the backend accepts and which are required.
 * The backend runs ValidationPipe({ whitelist, forbidNonWhitelisted }), so only properties that carry
 * at least one validation decorator are accepted; anything else makes the request fail with 400.
 */
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outArg = outIdx >= 0 ? args.splice(outIdx, 2)[1] : null;
const backend = path.resolve(args[0] || path.join(__dirname, ".."));
const ts = require(path.join(backend, "node_modules", "typescript"));

const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = walk(path.join(backend, "src")).filter((f) => f.endsWith(".ts") && !/\.spec\.ts$/.test(f));

const IGNORED = new Set([
  "ApiProperty",
  "ApiPropertyOptional",
  "Type",
  "Transform",
  "Expose",
  "ApiHideProperty",
  "Exclude",
]);
const TYPE_CHECK = {
  IsString: "string",
  IsNumber: "number",
  IsInt: "number",
  IsPositive: "number",
  IsBoolean: "boolean",
  IsArray: "array",
  IsEmail: "string",
  IsUUID: "string",
  IsDateString: "string",
  IsEnum: "enum",
};

const enums = {};
// Prisma enums
const schemaPath = path.join(backend, "prisma", "schema.prisma");
if (fs.existsSync(schemaPath)) {
  for (const m of fs.readFileSync(schemaPath, "utf8").matchAll(/enum\s+(\w+)\s*\{([^}]*)\}/g)) {
    enums[m[1]] = m[2]
      .split("\n")
      .map(
        (l) =>
          l
            .replace(/\/\/.*$/, "")
            .trim()
            .split(/\s+/)[0],
      )
      .filter(Boolean);
  }
}
const classes = {};
const routes = [];

const decoName = (d) => {
  const e = d.expression;
  if (ts.isCallExpression(e)) return { name: e.expression.getText(), args: e.arguments };
  return { name: e.getText(), args: [] };
};
const strArr = (n) => {
  if (!n) return [""];
  if (ts.isStringLiteralLike(n)) return [n.text];
  if (ts.isArrayLiteralExpression(n)) return n.elements.filter(ts.isStringLiteralLike).map((x) => x.text);
  if (ts.isObjectLiteralExpression(n)) {
    const p = n.properties.find((p) => p.name && p.name.getText() === "path");
    return p ? strArr(p.initializer) : [""];
  }
  return [""];
};

for (const file of files) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  ts.forEachChild(sf, (node) => {
    if (ts.isEnumDeclaration(node)) {
      enums[node.name.text] = node.members.map((m) =>
        m.initializer && ts.isStringLiteralLike(m.initializer) ? m.initializer.text : m.name.getText(),
      );
      return;
    }
    if (!ts.isClassDeclaration(node) || !node.name) return;
    const cname = node.name.text;
    const decos = (ts.canHaveDecorators(node) ? ts.getDecorators(node) : []) || [];
    const ctrl = decos.map(decoName).find((d) => d.name === "Controller");

    if (ctrl) {
      const bases = strArr(ctrl.args[0]);
      for (const m of node.members) {
        if (!ts.isMethodDeclaration(m)) continue;
        const mdecos = (ts.canHaveDecorators(m) ? ts.getDecorators(m) : []) || [];
        const http = mdecos.map(decoName).find((d) => ["Get", "Post", "Put", "Patch", "Delete"].includes(d.name));
        if (!http) continue;
        const subs = strArr(http.args[0]);
        let body = null;
        let query = null;
        const namedQuery = [];
        for (const p of m.parameters) {
          const pd = (ts.canHaveDecorators(p) ? ts.getDecorators(p) : []) || [];
          for (const d of pd.map(decoName)) {
            const tname = p.type && ts.isTypeReferenceNode(p.type) ? p.type.typeName.getText() : null;
            if (d.name === "Body" && d.args.length === 0) body = tname || "any";
            if (d.name === "Query" && d.args.length === 0) query = tname || "any";
            if (d.name === "Query" && d.args.length === 1 && ts.isStringLiteralLike(d.args[0]))
              namedQuery.push(d.args[0].text);
          }
        }
        for (const b of bases)
          for (const s of subs) {
            routes.push({
              method: http.name.toUpperCase(),
              path: ("/" + b + "/" + s).replace(/\/+/g, "/").replace(/\/$/, "") || "/",
              body,
              query,
              namedQuery,
              file: path.relative(backend, file),
            });
          }
      }
      return;
    }

    // DTO-like class
    const info = { fields: {}, extends: null };
    if (node.heritageClauses) {
      for (const h of node.heritageClauses) {
        if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        const t = h.types[0];
        const ex = t.expression;
        if (ts.isCallExpression(ex)) {
          const fn = ex.expression.getText();
          const arg0 = ex.arguments[0] ? ex.arguments[0].getText() : null;
          info.extends = { kind: fn, base: arg0 };
          if (
            (fn === "OmitType" || fn === "PickType") &&
            ex.arguments[1] &&
            ts.isArrayLiteralExpression(ex.arguments[1])
          ) {
            info.extends.keys = ex.arguments[1].elements.filter(ts.isStringLiteralLike).map((e) => e.text);
          }
        } else info.extends = { kind: "extends", base: ex.getText() };
      }
    }
    for (const m of node.members) {
      if (!ts.isPropertyDeclaration(m) || !m.name) continue;
      const decoInfos = ((ts.canHaveDecorators(m) ? ts.getDecorators(m) : []) || []).map(decoName);
      const names = decoInfos.map((d) => d.name);
      const validators = names.filter((n) => !IGNORED.has(n));
      const enumDeco = decoInfos.find((d) => d.name === "IsEnum");
      const inDeco = decoInfos.find((d) => d.name === "IsIn");
      let enumRef = null;
      let inValues = null;
      if (enumDeco && enumDeco.args[0]) enumRef = enumDeco.args[0].getText().replace(/^Object\.values\((.*)\)$/, "$1");
      if (inDeco && inDeco.args[0] && ts.isArrayLiteralExpression(inDeco.args[0]))
        inValues = inDeco.args[0].elements.filter(ts.isStringLiteralLike).map((e) => e.text);
      if (!validators.length) continue; // not whitelisted
      info.fields[m.name.getText()] = {
        optional: names.includes("IsOptional") || names.includes("ValidateIf"),
        types: [...new Set(validators.map((n) => TYPE_CHECK[n]).filter(Boolean))],
        ...(enumRef ? { enumRef } : {}),
        ...(inValues ? { values: inValues } : {}),
      };
    }
    classes[cname] = info;
  });
}

const finalizeEnums = () => {
  for (const c of Object.values(classes)) {
    for (const f of Object.values(c.fields)) {
      if (f.enumRef) {
        const vals = enums[f.enumRef] || enums[f.enumRef.split(".").pop()];
        if (vals) f.values = vals;
        delete f.enumRef;
      }
    }
  }
};
finalizeEnums();
const resolve = (name, seen = new Set()) => {
  if (!name || seen.has(name)) return null;
  seen.add(name);
  const c = classes[name];
  if (!c) return null;
  let fields = {};
  if (c.extends && c.extends.base) {
    const base = resolve(c.extends.base, seen);
    if (base) {
      fields = JSON.parse(JSON.stringify(base));
      if (c.extends.kind === "PartialType") for (const k of Object.keys(fields)) fields[k].optional = true;
      if (c.extends.kind === "OmitType" && c.extends.keys) for (const k of c.extends.keys) delete fields[k];
      if (c.extends.kind === "PickType" && c.extends.keys)
        for (const k of Object.keys(fields)) if (!c.extends.keys.includes(k)) delete fields[k];
    }
  }
  return { ...fields, ...c.fields };
};

const norm = (p) =>
  p
    .replace(/^\/?(api\/v1|api)(?=\/|$)/, "")
    .replace(/^\/?/, "/")
    .replace(/:[A-Za-z_]+/g, ":x");
const contract = {};
for (const r of routes) {
  const key = `${r.method} ${norm(r.path)}`;
  const body = r.body ? resolve(r.body) : null;
  const query = r.query ? resolve(r.query) : null;
  const entry = {
    body: body ? { dto: r.body, fields: body } : r.body ? { dto: r.body, unknown: true } : null,
    query: query ? { dto: r.query, fields: query } : r.query ? { dto: r.query, unknown: true } : null,
    namedQuery: r.namedQuery,
    file: r.file,
  };
  contract[key] = contract[key] || entry;
}
const out = outArg ? path.resolve(outArg) : path.resolve(__dirname, "..", "contracts", "api-routes.contract.json");
fs.writeFileSync(out, JSON.stringify(Object.fromEntries(Object.entries(contract).sort()), null, 1) + "\n");
console.log(`routes: ${Object.keys(contract).length}, DTO classes: ${Object.keys(classes).length} -> ${out}`);
const unknown = Object.entries(contract).filter(([, v]) => (v.body && v.body.unknown) || (v.query && v.query.unknown));
if (unknown.length)
  console.log(
    "unresolved DTOs:",
    unknown.map(([k, v]) => `${k} (${v.body && v.body.unknown ? v.body.dto : v.query.dto})`).join(", "),
  );
