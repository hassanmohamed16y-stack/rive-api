/** The plain guest token exists only at creation (and in a replay result); nothing reads it back from storage or logs it. */
import * as fs from "fs";
import * as path from "path";

const root = path.join(__dirname, "..");
const walk = (d: string): string[] =>
  fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    return e.isDirectory()
      ? e.name === "generated"
        ? []
        : walk(p)
      : p.endsWith(".ts") && !p.endsWith(".spec.ts")
        ? [p]
        : [];
  });
const files = walk(root);

describe("guest token is never stored or logged in plain form", () => {
  it("G-01 the Prisma schema has no plain token column", () => {
    const schema = fs.readFileSync(path.join(root, "../prisma/schema.prisma"), "utf8");
    expect(schema).not.toMatch(/^\s*guestAccessToken\s/m);
    expect(schema).toMatch(/guestAccessTokenHash\s+String\?\s+@unique/);
  });

  it("G-02 no source line passes the plain token to a logger or an audit record", () => {
    const offenders = files.flatMap((f) =>
      fs
        .readFileSync(f, "utf8")
        .split("\n")
        .map((l, i) => ({ f, l, i }))
        .filter(
          ({ l }) => /(logger|console)\.\w+\(.*guestAccessToken\b/i.test(l) || /audit.*guestAccessToken\b/i.test(l),
        ),
    );
    expect(offenders).toEqual([]);
  });

  it("G-03 no query selects or filters on a plain token field", () => {
    const offenders = files.flatMap((f) =>
      fs
        .readFileSync(f, "utf8")
        .split("\n")
        .filter((l) => /guestAccessToken:\s*true/.test(l) || /where:.*guestAccessToken\b/.test(l)),
    );
    expect(offenders).toEqual([]);
  });
});
