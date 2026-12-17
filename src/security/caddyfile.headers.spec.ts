import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * A4: the VPS serves the admin through Caddy (deploy/Caddyfile.web). These checks read the repository file
 * only; they cannot start Caddy, so they do not prove the live server answers with the headers.
 */
const caddyfile = readFileSync(join(__dirname, "..", "..", "deploy", "Caddyfile.web"), "utf8");

/** Text of a top-level block: "name {" ... matching "}" . */
function block(header: string): string {
  const start = caddyfile.indexOf(`\n${header} {`);
  if (start < 0) throw new Error(`block not found: ${header}`);
  let depth = 0;
  // the block's own "{" follows "<header> " (the header itself may contain a {$PLACEHOLDER})
  for (let i = start + 1 + header.length + 1; i < caddyfile.length; i += 1) {
    if (caddyfile[i] === "{") depth += 1;
    if (caddyfile[i] === "}") {
      depth -= 1;
      if (depth === 0) return caddyfile.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced block: ${header}`);
}

describe("deploy/Caddyfile.web admin security headers (A4)", () => {
  const snippet = block("(admin_security)");

  it("braces are balanced (a basic syntax check; Caddy itself is not run)", () => {
    const stripped = caddyfile.replace(/\{\$[A-Z_]+\}/g, "").replace(/#.*$/gm, "");
    expect((stripped.match(/\{/g) ?? []).length).toBe((stripped.match(/\}/g) ?? []).length);
  });

  it("the admin host imports it, together with the common headers and the pre-launch noindex lock", () => {
    const admin = block("admin.{$DOMAIN}");
    expect(admin).toContain("import common");
    expect(admin).toContain("import admin_security");
    expect(admin).toContain("import noindex");
    expect(admin).toContain("reverse_proxy admin:80");
  });

  it("sets what the page cannot set for itself: frame-ancestors, X-Frame-Options, Permissions-Policy, COOP", () => {
    expect(snippet).toContain('X-Frame-Options "DENY"');
    expect(snippet).toMatch(/Content-Security-Policy "[^"]*frame-ancestors 'none'/);
    expect(snippet).toContain('Cross-Origin-Opener-Policy "same-origin"');
    expect(snippet).toMatch(
      /Permissions-Policy "[^"]*camera=\(self\)[^"]*microphone=\(\)[^"]*geolocation=\(\)[^"]*payment=\(\)/,
    );
  });

  it("does not loosen anything: no unsafe-inline / unsafe-eval / wildcard in the header policy", () => {
    expect(snippet).not.toMatch(/unsafe-inline|unsafe-eval|\*/);
  });

  it("only the admin host gets it (the store, the API and n8n are unchanged)", () => {
    for (const host of ["{$DOMAIN}", "api.{$DOMAIN}", "n8n.{$DOMAIN}"]) {
      expect(block(host)).not.toContain("admin_security");
    }
  });

  it("keeps the shared snippets: HSTS, nosniff, and the noindex lock", () => {
    const common = block("(common)");
    expect(common).toContain("Strict-Transport-Security");
    expect(common).toContain("X-Content-Type-Options nosniff");
    expect(block("(noindex)")).toContain("X-Robots-Tag");
  });
});
