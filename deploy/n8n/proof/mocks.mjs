// Mock backend + Telegram + Bosta + Anthropic for the offline n8n proof. Nothing here contacts a real service.
// Records every request (method, path, query, body, whether the credential was right) in memory and on GET /__calls.
import http from "node:http";
import { createHmac } from "node:crypto";

export const TOKENS = {
  agent: "TEST-agent-token-0000000000000000000000",
  telegram: "TEST-telegram-bot-token",
  bosta: "TEST-bosta-key",
  anthropic: "TEST-anthropic-key",
  bostaHook: "TEST-bosta-hook-secret",
  hmac: "TEST-hmac-secret-000000000000000000000000",
};

export function startMocks(ports = { backend: 3999, telegram: 3998, bosta: 3997, anthropic: 3996 }) {
  const calls = [];
  // B4 edge cases: per-order overrides (null = 404) and a switch that makes status changes fail.
  const overrides = new Map();
  const flags = { failStatus: false };
  const json = (res, code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  const body = (req) =>
    new Promise((r) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => r(b));
    });
  const order = (n) => ({
    id: n,
    order_number: n,
    status: "READY_TO_SHIP",
    payment_method: "COD",
    payment_status: "PENDING",
    total: 50000,
    items: [],
    created_at: new Date().toISOString(),
    tracking_number: null,
    customer: { name: "TEST", phone: "01000000000" },
    shipping_address: { governorate: "Cairo", city: "Nasr City", street: "x" },
  });
  const mk = (name, handler) =>
    http.createServer(async (req, res) => {
      const raw = await body(req);
      const u = new URL(req.url, "http://x");
      let parsed = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = raw;
      }
      const rec = {
        svc: name,
        method: req.method,
        path: u.pathname,
        query: Object.fromEntries(u.searchParams),
        body: parsed,
        auth: req.headers.authorization || req.headers["x-api-key"] || "",
        idem: req.headers["idempotency-key"] || "",
      };
      if (u.pathname !== "/__calls") calls.push(rec);
      if (u.pathname === "/__calls") return json(res, 200, calls);
      return handler(req, res, u, parsed, raw, rec);
    });
  const backend = mk("backend", (req, res, u, b, raw, rec) => {
    if (rec.auth !== `Bearer ${TOKENS.agent}`) return json(res, 401, { error: "bad token" });
    const p = u.pathname.replace("/api/v1/agent", "");
    if (p === "/webhook-signature/verify") {
      if (!b || typeof b !== "object") return json(res, 400, { error: "no json body" });
      const ts = Number(b.timestamp);
      if (Math.abs(Date.now() / 1000 - ts) > 300) return json(res, 200, { ok: false, reason: "stale_timestamp" });
      const exp = "v1=" + createHmac("sha256", TOKENS.hmac).update(`${ts}.${b.raw_body}`, "utf8").digest("hex");
      return json(res, 200, exp === b.signature ? { ok: true, reason: "ok" } : { ok: false, reason: "bad_signature" });
    }
    if (req.method === "POST")
      return json(
        res,
        flags.failStatus && p.endsWith("/status") ? 500 : 200,
        flags.failStatus && p.endsWith("/status") ? { error: "boom" } : { ok: true },
      );
    if (/^\/orders\/[^/]+$/.test(p)) {
      const n = p.split("/")[2];
      if (overrides.has(n) && overrides.get(n) === null) return json(res, 404, { error: "not found" });
      return json(res, 200, { data: { ...order(n), ...(overrides.get(n) || {}) } });
    }
    if (p === "/orders") return json(res, 200, { data: [order("RIV-1001")], has_more: false, next_cursor: null });
    if (p === "/payments") return json(res, 200, { data: [], has_more: false, next_cursor: null });
    if (p === "/products") return json(res, 200, { data: [], has_more: false, next_cursor: null });
    return json(res, 200, { data: [], has_more: false, next_cursor: null });
  });
  const telegram = mk("telegram", (req, res, u) => {
    if (u.pathname !== `/bot${TOKENS.telegram}/sendMessage`)
      return json(res, 401, { ok: false, description: "Unauthorized" });
    return json(res, 200, { ok: true, result: { message_id: 1 } });
  });
  const bosta = mk("bosta", (req, res, u, b, raw, rec) => {
    if (rec.auth !== TOKENS.bosta) return json(res, 401, { error: "bad key" });
    if (u.pathname.endsWith("/cities"))
      return json(res, 200, { data: { list: [{ _id: "c1", name: "Cairo", nameAr: "القاهرة" }] } });
    return json(res, 200, { _id: "d1", trackingNumber: "TEST-TRK-1" });
  });
  const anthropic = mk("anthropic", (req, res, u, b, raw, rec) => {
    if (rec.auth !== TOKENS.anthropic) return json(res, 401, { error: "bad key" });
    return json(res, 200, { content: [{ type: "text", text: "رد تجريبي" }] });
  });
  const servers = [
    [backend, ports.backend],
    [telegram, ports.telegram],
    [bosta, ports.bosta],
    [anthropic, ports.anthropic],
  ];
  return Promise.all(servers.map(([s, p]) => new Promise((r) => s.listen(p, "127.0.0.1", r)))).then(() => ({
    calls,
    setOrder: (n, o) => overrides.set(n, o),
    setFailStatus: (v) => (flags.failStatus = v),
    close: () => servers.forEach(([s]) => s.close()),
  }));
}
