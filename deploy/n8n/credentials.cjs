#!/usr/bin/env node
// Builds the n8n credentials from the environment of THIS process only, and writes them to a file for `n8n import:credentials`.
// import.sh runs it inside the n8n container with the secrets passed to this one command, so they never become part of the
// container's own environment (that is how a Code node could read them). Empty secrets are skipped (feature not configured).
// Every credential that makes outgoing requests is limited to the host it is for ("Allowed HTTP Request Domains"), so a workflow
// editor cannot point it at a server of their own to read it.
// Usage: node credentials.cjs <out-file>
"use strict";
const { writeFileSync } = require("node:fs");

function buildCredentials(env) {
  const out = [];
  const header = (id, name, headerName, value, domains) => ({
    id,
    name,
    type: "httpHeaderAuth",
    data: {
      name: headerName,
      value,
      ...(domains
        ? { allowedHttpRequestDomains: "domains", allowedDomains: domains }
        : { allowedHttpRequestDomains: "none" }),
    },
  });
  if (env.AGENT_N8N_TOKEN) {
    const host = new URL(env.RIVE_API_URL || "http://backend:3000").hostname;
    out.push(header("rivAgentTok1", "Rive agent token", "Authorization", `Bearer ${env.AGENT_N8N_TOKEN}`, host));
  }
  if (env.TELEGRAM_BOT_TOKEN) {
    out.push({
      id: "rivTelegram1",
      name: "Rive Telegram bot",
      type: "telegramApi",
      data: { accessToken: env.TELEGRAM_BOT_TOKEN, baseUrl: env.TELEGRAM_API_BASE || "https://api.telegram.org" },
    });
  }
  if (env.BOSTA_API_KEY)
    out.push(
      header(
        "rivBostaKey1",
        "Bosta API key",
        "Authorization",
        env.BOSTA_API_KEY,
        new URL(env.BOSTA_API_BASE || "https://app.bosta.co/api/v2").hostname,
      ),
    );
  if (env.ANTHROPIC_API_KEY)
    out.push(
      header(
        "rivAnthropic1",
        "Anthropic API key",
        "x-api-key",
        env.ANTHROPIC_API_KEY,
        new URL(env.ANTHROPIC_API_URL || "https://api.anthropic.com/v1/messages").hostname,
      ),
    );
  // Incoming webhook secret (Bosta sends it in the Authorization header): only the Webhook node uses it; no HTTP node may.
  if (env.BOSTA_WEBHOOK_SECRET)
    out.push(header("rivBostaHook1", "Bosta webhook secret", "Authorization", env.BOSTA_WEBHOOK_SECRET, null));
  return out;
}

module.exports = { buildCredentials };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: credentials.cjs <out-file>");
    process.exit(2);
  }
  const creds = buildCredentials(process.env);
  writeFileSync(file, JSON.stringify(creds), { mode: 0o600 });
  console.log(`credentials: ${creds.map((c) => c.name).join(", ") || "(none)"}`);
}
