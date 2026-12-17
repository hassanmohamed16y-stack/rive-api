#!/usr/bin/env node
// Turns the workflow files in deploy/n8n-workflows/ into importable ones (n8n 2.x blocks $env inside nodes):
//   * `$env.NAME` for the NON-secret settings below is replaced by the literal value from the environment/.env file;
//   * the derived flags (TELEGRAM_CONFIGURED, ...) say whether a secret exists, without ever giving the secret to a workflow;
//   * every workflow is written with "active": false (the owner publishes by hand after import);
//   * the result is checked: no `$env`, `process.env` or `$vars` may remain, or the script exits 1 and writes nothing.
// Secrets (agent token, Telegram bot token, Bosta key, Anthropic key, Bosta webhook secret) are NOT handled here: see credentials.mjs.
// Usage: node prepare-workflows.cjs <in-dir> <out-dir>      (values come from process.env; deploy/n8n/import.sh loads deploy/.env)
"use strict";
const { readdirSync, readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { join } = require("node:path");

const CONFIG_NAMES = [
  "RIVE_API_URL",
  "SITE_DOMAIN",
  "N8N_HOST",
  "SEND_MODE",
  "ALLOWED_TEST_RECIPIENTS",
  "BOSTA_AUTO_CREATE",
  "ANTHROPIC_MODEL",
  "TELEGRAM_OWNER_CHAT_ID",
  "BOSTA_API_BASE",
  "ANTHROPIC_API_URL",
  "ALLOW_TEST_MODE",
];
const DEFAULTS = {
  ALLOW_TEST_MODE: "false",
  BOSTA_API_BASE: "https://app.bosta.co/api/v2",
  ANTHROPIC_API_URL: "https://api.anthropic.com/v1/messages",
};
const DERIVED = {
  TELEGRAM_CONFIGURED: (e) => Boolean(e.TELEGRAM_BOT_TOKEN && e.TELEGRAM_OWNER_CHAT_ID),
  BOSTA_CONFIGURED: (e) => Boolean(e.BOSTA_API_KEY),
  ANTHROPIC_CONFIGURED: (e) => Boolean(e.ANTHROPIC_API_KEY),
};
const SECRET_NAMES = [
  "AGENT_SERVICE_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "BOSTA_API_KEY",
  "ANTHROPIC_API_KEY",
  "BOSTA_WEBHOOK_SECRET",
  "RIVE_AGENT_WEBHOOK_SECRET",
];

function substitute(text, env) {
  const values = {};
  for (const n of CONFIG_NAMES) values[n] = String(env[n] || DEFAULTS[n] || "");
  for (const [n, fn] of Object.entries(DERIVED)) values[n] = fn(env);
  return text.replace(/\$env\.([A-Z][A-Z0-9_]*)\b/g, (m, name) => {
    if (!(name in values)) throw new Error(`unknown $env.${name} (secrets must be n8n credentials, not $env)`);
    // JSON string/boolean literal; escaped again because the text sits inside a JSON string in the workflow file.
    return JSON.stringify(JSON.stringify(values[name])).slice(1, -1);
  });
}

function prepare(inDir, outDir, env) {
  const out = [];
  for (const f of readdirSync(inDir)
    .filter((x) => /^P\d-\d+_.*\.json$/.test(x))
    .sort()) {
    const wf = JSON.parse(substitute(readFileSync(join(inDir, f), "utf8"), env));
    wf.active = false;
    const text = JSON.stringify(wf, null, 2);
    for (const bad of [/\$env\b/, /process\.env/, /\$vars\b/])
      if (bad.test(text)) throw new Error(`${f}: ${bad} remains after substitution`);
    for (const s of SECRET_NAMES)
      if (env[s] && env[s].length > 8 && text.includes(env[s])) throw new Error(`${f}: contains the value of ${s}`);
    out.push([f, text]);
  }
  mkdirSync(outDir, { recursive: true });
  for (const [f, text] of out) writeFileSync(join(outDir, f), text);
  return out.length;
}

module.exports = { CONFIG_NAMES, DERIVED, substitute, prepare };

if (require.main === module) {
  const [, , inDir, outDir] = process.argv;
  if (!inDir || !outDir) {
    console.error("usage: prepare-workflows.cjs <in-dir> <out-dir>");
    process.exit(2);
  }
  try {
    console.log(`prepared ${prepare(inDir, outDir, process.env)} workflows -> ${outDir}`);
  } catch (e) {
    console.error(String(e.message || e));
    process.exit(1);
  }
}
