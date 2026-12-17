// Opens every public store page and every admin page of the LOCAL stack (deploy/local-stack.sh) in a real browser, through Caddy,
// and reports: HTTP status, console errors, failed requests, and page errors per URL. Exit code 1 if any page is broken.
//   NODE_PATH=<a folder with playwright installed, e.g. ../rive-storefront/node_modules> node deploy/local-browser-check.mjs
// Env: RIVE_BROWSER (chromium path, optional), RIVE_LOCAL_ADMIN_PASSWORD (admin password; read from deploy/.env if unset).
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const envFile = process.env.RIVE_ENV_FILE || join(here, ".env");
let password = process.env.RIVE_LOCAL_ADMIN_PASSWORD;
if (!password) password = readFileSync(envFile, "utf8").match(/^ADMIN_INITIAL_PASSWORD=(.*)$/m)?.[1];
const adminEmail = readFileSync(envFile, "utf8").match(/^SEED_ADMIN_EMAIL=(.*)$/m)?.[1];
const D = process.env.RIVE_LOCAL_DOMAIN || "rive.test";
const STORE = `https://${D}`,
  ADMIN = `https://admin.${D}`;
const storePages = [
  "/",
  "/shop",
  "/categories",
  "/collections",
  "/offers",
  "/under-200",
  "/search?q=test",
  "/about",
  "/contact",
  "/cart",
  "/checkout",
  "/track",
  "/product/local-test-product",
  "/shop?category=local-test-category",
  "/pages/privacy",
];
// The four policy pages are seeded UNPUBLISHED and empty, so /pages/<slug> must answer 404 until the owner publishes them.
const unpublished = ["/pages/about-us", "/pages/return-policy", "/pages/faq", "/pages/terms"];
const adminPages = [
  "/dashboard",
  "/dashboard/orders",
  "/dashboard/orders/new",
  "/dashboard/products",
  "/dashboard/categories",
  "/dashboard/collections",
  "/dashboard/bundles",
  "/dashboard/stock",
  "/dashboard/customers",
  "/dashboard/coupons",
  "/dashboard/reviews",
  "/dashboard/returns",
  "/dashboard/refunds",
  "/dashboard/payments",
  "/dashboard/expenses",
  "/dashboard/suppliers",
  "/dashboard/banners",
  "/dashboard/static-pages",
  "/dashboard/message-templates",
  "/dashboard/shipping-zones",
  "/dashboard/stats",
  "/dashboard/users",
  "/dashboard/settings",
  "/dashboard/security",
  "/dashboard/audit-log",
  "/dashboard/inbox",
  "/dashboard/conversations",
  "/dashboard/abandoned-carts",
  "/dashboard/automation",
  "/dashboard/notification-outbox",
  "/dashboard/system-lists",
  "/dashboard/app",
];
const browser = await chromium.launch({
  executablePath: process.env.RIVE_BROWSER || undefined,
  args: ["--no-sandbox", `--host-resolver-rules=MAP ${D} 127.0.0.1, MAP *.${D} 127.0.0.1`],
});
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, locale: "ar-EG" });
const page = await ctx.newPage();
let bad = 0,
  total = 0;
async function visit(base, path, authed = false) {
  const issues = [];
  // The local certificate is not trusted, so the service worker cannot register: that message is an artefact of the local setup only.
  const onConsole = (m) => {
    if (m.type() === "error" && !/SSL certificate error/.test(m.text()))
      issues.push("console: " + m.text().slice(0, 120));
  };
  const onPageErr = (e) => issues.push("pageerror: " + String(e.message).slice(0, 120));
  const onFail = (r) =>
    !/sw\.js/.test(r.url()) && issues.push("requestfailed: " + r.url().replace(/\?.*/, "").slice(0, 100));
  const onResp = (r) => {
    if (r.status() >= 400 && !/sw\.js/.test(r.url()))
      issues.push(`http ${r.status()}: ` + r.url().replace(/\?.*/, "").replace("https://", "").slice(0, 90));
  };
  page.on("response", onResp);
  page.on("console", onConsole);
  page.on("pageerror", onPageErr);
  page.on("requestfailed", onFail);
  let status = 0;
  try {
    const r = await page.goto(base + path, { waitUntil: "networkidle", timeout: 30000 });
    status = r?.status() ?? 0;
  } catch (e) {
    issues.push("goto: " + String(e.message).slice(0, 100));
  }
  if (authed) {
    // the shell alone answers 200 for everything: prove the session is real (still on the route, heading visible)
    if (/\/login/.test(page.url())) issues.push("redirected to /login (no session)");
    else if (
      !(await page
        .locator("main h1, main h2, main")
        .first()
        .isVisible()
        .catch(() => false))
    )
      issues.push("no main content");
  }
  page.off("response", onResp);
  page.off("console", onConsole);
  page.off("pageerror", onPageErr);
  page.off("requestfailed", onFail);
  total++;
  const ok = status > 0 && status < 400 && issues.length === 0;
  if (!ok) bad++;
  console.log(
    `${ok ? "OK  " : "FAIL"} ${status} ${base.replace("https://", "")}${path}${issues.length ? "  | " + [...new Set(issues)].slice(0, 3).join(" | ") : ""}`,
  );
}
for (const p of storePages) await visit(STORE, p);
for (const p of unpublished) {
  const r = await page.goto(STORE + p, { waitUntil: "networkidle" });
  total++;
  const ok = r?.status() === 404;
  if (!ok) bad++;
  console.log(`${ok ? "OK  " : "FAIL"} ${r?.status()} ${D}${p} (expected 404 while unpublished)`);
}
await page.goto(ADMIN + "/login", { waitUntil: "networkidle" });
await page.fill('input:not([type="password"])', adminEmail);
await page.fill('input[type="password"]', password);
await page.click('button[type="submit"]');
await page.waitForURL(/dashboard/, { timeout: 20000 });
await page.waitForLoadState("networkidle");
// First reload after the login redirect aborts the page's own refresh call (a script artefact), so warm up once and do not count it.
await page.goto(ADMIN + "/dashboard", { waitUntil: "networkidle" });
for (const p of adminPages) await visit(ADMIN, p, true);
await browser.close();
console.log(`\n${total - bad}/${total} pages clean`);
process.exit(bad ? 1 : 0);
