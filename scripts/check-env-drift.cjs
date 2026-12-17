#!/usr/bin/env node
/* Configuration-drift guard.
 *
 * One registry (scripts/env-registry.json) must agree with every place a variable lives:
 *   - the code that reads it (src, scripts, prisma, n8n workflows)         -> E1 / E4
 *   - .env.example                                                         -> E2 / E3
 *   - deploy/docker-compose*.yml, docker-compose.yml, deploy/setup*.sh     -> E5 / E6
 *   - docs/ENV_VARIABLES.md (generated from the registry)                  -> E7
 *   - live documentation that names a variable                             -> E8
 * Fails (exit 1) on any difference. A deliberate exception is written in the registry with a reason
 * (`unused`, `exampleExempt`, `notPassedByCompose`), never in this file.
 *
 *   node scripts/check-env-drift.cjs            check
 *   node scripts/check-env-drift.cjs --write    regenerate docs/ENV_VARIABLES.md
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const KIND_LABEL = {
  required: "مطلوب (الإنتاج لا يبدأ بدونه)",
  feature: "مطلوب عند استخدام الميزة",
  optional: "اختياري",
  "test-only": "اختبار فقط",
  platform: "تضعه المنصة (لا تضبطه يدويًا)",
  deploy: "نشر/Docker فقط",
  legacy: "قديم (لا يقرأه الكود أو بديل)",
};

function gitFiles(root) {
  return execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
}
const read = (root, f) => fs.readFileSync(path.join(root, f), "utf8");
const UP = "[A-Z][A-Z0-9_]*";

function loadRegistry(root) {
  return JSON.parse(read(root, "scripts/env-registry.json")).variables;
}
function loadNotVariables(root) {
  return JSON.parse(read(root, "scripts/env-registry.json")).notVariables || {};
}
// Historical reports (moved to docs/archive/ by the documentation clean-up) describe retired state and may name retired variables.
const isHistorical = (f) =>
  f.startsWith("docs/archive/") || /(_REPORT|_REVIEW|_AUDIT|_AUDIT_[A-Z]+|PENTEST_LOG|BRIDGE_STATUS)\.md$/.test(f);

/** Variables the application code reads, found without running it. */
function discover(root, files) {
  const code = new Set();
  const consumers = new Map(); // name -> Set(files) of every place that reads/uses it (for E4)
  const note = (n, f) => {
    if (!consumers.has(n)) consumers.set(n, new Set());
    consumers.get(n).add(f);
  };
  for (const f of files) {
    const isSrc = /^src\/.+\.ts$/.test(f) && !/\.(spec|test)\.ts$/.test(f);
    const isScript = /^(scripts|prisma)\/.+\.(js|cjs|mjs|ts)$/.test(f) && f !== "scripts/check-env-drift.cjs";
    if (isSrc || isScript) {
      const t = read(root, f);
      for (const m of t.matchAll(new RegExp(`\\b(?:process\\.env|env|environment)\\.(${UP})\\b`, "g"))) {
        if (isSrc) code.add(m[1]);
        note(m[1], f);
      }
      for (const m of t.matchAll(new RegExp(`[A-Z_]*_ENV\\s*=\\s*"(${UP})"`, "g"))) {
        code.add(m[1]);
        note(m[1], f);
      }
      const req = t.match(/productionRequiredVariables\s*=\s*\[([\s\S]*?)\]/);
      if (req)
        for (const m of req[1].matchAll(new RegExp(`"(${UP})"`, "g"))) {
          code.add(m[1]);
          note(m[1], f);
        }
      if (isScript) for (const m of t.matchAll(new RegExp(`process\\.env\\.(${UP})`, "g"))) note(m[1], f);
    }
    if (f === "prisma/schema.prisma")
      for (const m of read(root, f).matchAll(new RegExp(`env\\("(${UP})"\\)`, "g"))) {
        code.add(m[1]);
        note(m[1], f);
      }
    // n8n import tooling: turns settings and secrets into workflow text / credentials (secrets never reach the n8n container's env).
    if (/^deploy\/n8n\/[^/]+\.cjs$/.test(f))
      for (const m of read(root, f).matchAll(new RegExp(`\\benv\\.(${UP})\\b`, "g"))) note(m[1], f);
    if (/^deploy\/n8n-workflows\/.+\.json$/.test(f))
      for (const m of read(root, f).matchAll(new RegExp(`\\$env\\.(${UP})`, "g"))) note(m[1], f);
  }
  return { code, consumers };
}

function exampleVars(root) {
  const s = new Set();
  for (const l of read(root, ".env.example").split("\n")) {
    const m = l.match(new RegExp(`^(?:# ?)?(${UP})=`));
    if (m) s.add(m[1]);
  }
  return s;
}

/** ${VAR} references in a compose file, and (for the backend service) the keys under environment:. */
function composeInfo(text) {
  const refs = new Set();
  for (const m of text.matchAll(new RegExp(`\\$\\{(${UP})`, "g"))) refs.add(m[1]);
  const backendKeys = new Set();
  const lines = text.split("\n");
  let svc = null,
    inEnv = false,
    envIndent = 0;
  for (const line of lines) {
    const s = line.match(/^  ([a-z0-9_-]+):\s*$/);
    if (s) {
      svc = s[1];
      inEnv = false;
      continue;
    }
    if (svc !== "backend" && svc !== "api") continue;
    const e = line.match(/^(\s+)environment:\s*$/);
    if (e) {
      inEnv = true;
      envIndent = e[1].length;
      continue;
    }
    if (inEnv) {
      const ind = line.match(/^(\s*)/)[1].length;
      if (line.trim() && ind <= envIndent) {
        inEnv = false;
        continue;
      }
      const k = line.match(new RegExp(`^\\s+(${UP}):`));
      if (k) backendKeys.add(k[1]);
    }
  }
  return { refs, backendKeys };
}

/** KEY= lines inside the .env template that deploy/setup*.sh writes, plus ask/ask-like prompts. */
function setupKeys(text) {
  const keys = new Set();
  const heredoc = text.match(/cat > "\$ENV_FILE" <<EOF([\s\S]*?)\nEOF/);
  if (heredoc) for (const m of heredoc[1].matchAll(new RegExp(`^(${UP})=`, "gm"))) keys.add(m[1]);
  for (const m of text.matchAll(new RegExp(`^\\s*ask (${UP})\\b`, "gm"))) keys.add(m[1]);
  return keys;
}

const ENV_PREFIXES =
  /^(PAYMOB|WHATSAPP|AGENT|TELEGRAM|WEB_PUSH|STORE|TURNSTILE|META|NEON|GOOGLE|EMAIL|CLOUDINARY|JWT|INTERNAL|RIVE|AUTH_COOKIE|PUBLIC|THROTTLE|ADMIN|DATABASE|DIRECT|STRIPE|POSTGRES|N8N|BOSTA|ANTHROPIC|BACKUP|SEND|TWO_FACTOR|TRUST|FRONTEND|SENTRY|LOG)_/;

function analyze(root) {
  const problems = [];
  const files = gitFiles(root);
  const reg = loadRegistry(root);
  const byName = new Map(reg.map((v) => [v.name, v]));
  const names = new Set(byName.keys());
  const add = (code, msg) => problems.push(`${code}: ${msg}`);
  if (names.size !== reg.length) add("E0", "duplicate names in scripts/env-registry.json");

  const { code, consumers } = discover(root, files);
  const example = exampleVars(root);

  for (const n of [...code].sort())
    if (!names.has(n)) add("E1", `${n} is read by the code but missing from scripts/env-registry.json`);

  for (const v of reg) {
    const inExample = example.has(v.name);
    const wanted = (v.scope === "backend" && v.kind !== "platform") || v.exampleOk;
    if (wanted && !inExample && !v.exampleExempt)
      add(
        "E2",
        `${v.name} is in the registry but not in .env.example (add it, or give the registry entry an "exampleExempt" reason)`,
      );
    if (!wanted && inExample)
      add(
        "E2",
        `${v.name} has scope "${v.scope}" but is in .env.example (only backend variables, or entries with exampleOk, belong there)`,
      );
  }
  for (const n of [...example].sort())
    if (!names.has(n)) add("E3", `${n} is in .env.example but missing from the registry`);

  // compose / setup
  const composeFiles = files.filter((f) => /^(deploy\/)?docker-compose[^/]*\.yml$/.test(f));
  const refsAll = new Set(),
    backendKeysAll = new Set();
  const usedIn = new Map();
  const mark = (n, f) => {
    if (!usedIn.has(n)) usedIn.set(n, new Set());
    usedIn.get(n).add(f);
  };
  for (const f of composeFiles) {
    const { refs, backendKeys } = composeInfo(read(root, f));
    refs.forEach((n) => {
      refsAll.add(n);
      mark(n, f);
    });
    backendKeys.forEach((n) => {
      backendKeysAll.add(n);
      mark(n, f);
    });
  }
  const setupAll = new Set();
  const setupFiles = files.filter((f) => /^deploy\/setup[^/]*\.sh$/.test(f));
  for (const f of setupFiles)
    setupKeys(read(root, f)).forEach((n) => {
      setupAll.add(n);
      mark(n, f);
    });
  const templateKeys = new Set();
  for (const f of setupFiles) {
    const t = read(root, f).match(/cat > "\$ENV_FILE" <<EOF([\s\S]*?)\nEOF/);
    if (t) for (const m of t[1].matchAll(new RegExp(`^(${UP})=`, "gm"))) templateKeys.add(m[1]);
  }

  for (const n of [...refsAll, ...backendKeysAll, ...setupAll].sort())
    if (!names.has(n) && !/^(PATH|HOME|DOLLAR)$/.test(n))
      add("E5", `${n} appears in compose/setup but is missing from the registry`);

  // E6: "deployed" vars must reach the container: setup template, or compose environment/${} reference.
  const deployedSet = new Set([...refsAll, ...backendKeysAll, ...templateKeys]);
  for (const v of reg) {
    if (v.deployed && !deployedSet.has(v.name) && v.scope !== "platform")
      add(
        "E6",
        `${v.name} is marked deployed:true but neither the deploy .env template (setup*.sh) nor any compose file sets it`,
      );
    if (!v.deployed && v.scope === "backend" && (backendKeysAll.has(v.name) || templateKeys.has(v.name)))
      add("E6", `${v.name} is set by the deploy .env template or compose but the registry says deployed:false`);
  }
  for (const [f, setupFile] of [
    ["deploy/docker-compose.yml", "deploy/setup.sh"],
    ["deploy/docker-compose.lite.yml", "deploy/setup-lite.sh"],
  ]) {
    // every ${VAR:?...} (required by compose) must be written by (or asked in) the matching setup script
    const text = read(root, setupFile);
    const keys = new Set([...setupKeys(text)]);
    const tpl = text.match(/cat > "\$ENV_FILE" <<EOF([\s\S]*?)\nEOF/);
    if (tpl) for (const m of tpl[1].matchAll(new RegExp(`^(${UP})=`, "gm"))) keys.add(m[1]);
    for (const m of read(root, f).matchAll(new RegExp(`\\$\\{(${UP}):\\?`, "g"))) {
      if (!keys.has(m[1])) add("E6", `${f} requires \${${m[1]}} but ${setupFile} neither writes nor asks for it`);
    }
  }

  // E4: every registry variable has a consumer somewhere
  const inCompose = new Set([...refsAll, ...backendKeysAll]);
  for (const v of reg) {
    const has = consumers.has(v.name) || inCompose.has(v.name) || setupAll.has(v.name) || templateKeys.has(v.name);
    if (!has && !v.unused && v.scope !== "platform")
      add(
        "E4",
        `${v.name} has no consumer (code, scripts, prisma, compose, setup, n8n workflow); give it an "unused" reason or remove it`,
      );
    if (
      v.unused &&
      consumers.has(v.name) &&
      v.kind !== "test-only" &&
      [...consumers.get(v.name)].some((f) => /^src\/.+\.ts$/.test(f))
    )
      add("E4", `${v.name} is marked unused but code reads it`);
  }

  // E7: docs/ENV_VARIABLES.md is generated
  const want = renderDocs(reg);
  const docPath = "docs/ENV_VARIABLES.md";
  const have = fs.existsSync(path.join(root, docPath)) ? read(root, docPath) : null;
  if (have !== want) add("E7", `${docPath} is out of date with the registry (run: npm run docs:env)`);

  // E8: live docs must not name a variable that is not in the registry
  const notVars = loadNotVariables(root);
  const docs = files.filter((f) => /\.md$/.test(f) && !isHistorical(f) && f !== docPath);
  for (const f of docs) {
    for (const m of read(root, f).matchAll(new RegExp("`(" + UP + ")`", "g"))) {
      const n = m[1];
      if (n.includes("_") && ENV_PREFIXES.test(n) && !names.has(n) && !(n in notVars))
        add("E8", `${f} names ${n}, which is not a registered variable`);
    }
  }
  return problems;
}

function renderDocs(reg) {
  const esc = (s) => String(s).replace(/\|/g, "\\|");
  const groups = [
    ["required", "مطلوبة"],
    ["feature", "مطلوبة عند استخدام الميزة"],
    ["optional", "اختيارية"],
    ["deploy", "للنشر (Docker/n8n/النسخ الاحتياطي)"],
    ["platform", "تضعها المنصة"],
    ["test-only", "للاختبار فقط"],
    ["legacy", "قديمة / غير مستخدمة"],
  ];
  const out = [];
  out.push("# متغيرات البيئة (ENV_VARIABLES)");
  out.push("");
  out.push(
    "> **ملف مولَّد** من `scripts/env-registry.json` بالأمر `npm run docs:env` — لا تعدّله يدويًا. الحارس `npm run check:env` (يعمل في CI) يفشل إن اختلف هذا الملف أو `.env.example` أو compose أو الكود عن السجل.",
  );
  out.push("> القيم في عمود «مثال» أمثلة غير سرية فقط؛ لا تضع أسرارًا حقيقية في أي ملف أو commit.");
  out.push("");
  out.push(`عدد المتغيرات: ${reg.length}. «سر؟ نعم» = لا تظهره في لوج أو محادثة أو commit.`);
  for (const [kind, title] of groups) {
    const rows = reg.filter((v) => v.kind === kind);
    if (!rows.length) continue;
    out.push("");
    out.push(`## ${title} (${rows.length})`);
    out.push("");
    out.push("| الاسم | النطاق | الغرض | مثال غير سري | سر؟ | يصل الحاوية عبر deploy؟ |");
    out.push("|---|---|---|---|---|---|");
    for (const v of rows)
      out.push(
        `| \`${v.name}\` | ${v.scope} | ${esc(v.purpose)}${v.unused ? ` _(غير مستخدم: ${esc(v.unused)})_` : ""} | ${v.example ? "`" + esc(v.example) + "`" : "—"} | ${v.secret ? "نعم" : "لا"} | ${v.deployed ? "نعم" : "—"} |`,
      );
  }
  out.push("");
  out.push("## ملاحظات");
  out.push(
    "- `deploy/.env` تولّده `deploy/setup.sh` / `setup-lite.sh` وتمرره compose للباك إند عبر `env_file`، لذلك أي متغير فيه يصل الحاوية حتى لو لم يُذكر في compose.",
  );
  out.push("- Prisma يقرأ `DATABASE_URL` و`DIRECT_DATABASE_URL` من `prisma/schema.prisma`.");
  out.push("- الإنتاج لا يبدأ إن غاب أحد المتغيرات «المطلوبة» (انظر `src/config/environment.validation.ts`).");
  out.push("");
  return out.join("\n");
}

module.exports = { analyze, renderDocs, loadRegistry, discover, composeInfo, setupKeys, exampleVars };

if (require.main === module) {
  const root = path.resolve(__dirname, "..");
  if (process.argv.includes("--write")) {
    fs.writeFileSync(path.join(root, "docs/ENV_VARIABLES.md"), renderDocs(loadRegistry(root)));
    console.log("docs/ENV_VARIABLES.md written");
  } else {
    const problems = analyze(root);
    if (problems.length) {
      console.error(problems.join("\n") + `\n\n${problems.length} configuration drift problem(s).`);
      process.exit(1);
    }
    console.log("env drift guard OK");
  }
}
