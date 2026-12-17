import * as fs from "fs";
import * as path from "path";

/**
 * Container hardening (CONT-01). Docker is not available in CI here, so these tests pin the files; the permission model itself
 * was checked by running the app as an unprivileged user on a read-only copy of the tree.
 */
const root = path.join(__dirname, "../..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
const code = (t: string) =>
  t
    .split("\n")
    .filter((l) => !l.trim().startsWith("#"))
    .join("\n");

describe("Dockerfiles run unprivileged", () => {
  it("C-01 backend: USER node after the files are in place, and no commented-out USER left behind", () => {
    const t = code(read("Dockerfile"));
    const runner = t.slice(t.lastIndexOf("FROM node:22-alpine AS runner"));
    expect(runner).toMatch(/^USER node$/m);
    expect(runner.indexOf("USER node")).toBeGreaterThan(runner.indexOf("RUN chmod +x ./entrypoint.sh"));
    expect(runner.indexOf("USER node")).toBeLessThan(runner.indexOf("ENTRYPOINT"));
  });

  it("C-02 store: USER node, and .next is owned by node (Next writes its caches there at run time)", () => {
    const t = code(read("deploy/dockerfiles/store.Dockerfile"));
    expect(t).toMatch(/^USER node$/m);
    expect(t).toMatch(/COPY --from=build --chown=node:node \/app\/\.next \.\/\.next/);
  });

  it("C-03 admin: unprivileged nginx on 8080, and the reverse proxy points at 8080", () => {
    const t = code(read("deploy/dockerfiles/admin.Dockerfile"));
    expect(t).toMatch(/FROM nginxinc\/nginx-unprivileged/);
    expect(t).toMatch(/listen 8080;/);
    expect(t).toMatch(/^USER 101$/m);
    expect(t).not.toMatch(/listen 80;/);
    for (const f of ["deploy/Caddyfile", "deploy/Caddyfile.web"]) {
      expect(read(f)).toMatch(/reverse_proxy admin:8080/);
      expect(read(f)).not.toMatch(/reverse_proxy admin:80\b(?!\d)/);
    }
  });
});

describe("compose services drop capabilities", () => {
  const block = (file: string, svc: string) => {
    const m = read(file).match(new RegExp(`^  ${svc}:\\n((?:    .*\\n|\\n)*)`, "m"));
    expect(m).not.toBeNull();
    return code(m![0]);
  };
  const cases: Array<[string, string]> = [
    ["deploy/docker-compose.yml", "backend"],
    ["deploy/docker-compose.lite.yml", "backend"],
    ["deploy/docker-compose.yml", "store"],
    ["deploy/docker-compose.web.yml", "store"],
    ["deploy/docker-compose.yml", "admin"],
    ["deploy/docker-compose.web.yml", "admin"],
  ];
  it.each(cases)("C-04 %s %s: cap_drop ALL + no-new-privileges", (file, svc) => {
    const b = block(file, svc);
    expect(b).toMatch(/cap_drop: \[ALL\]/);
    expect(b).toMatch(/no-new-privileges:true/);
  });

  it.each([["deploy/docker-compose.yml"], ["deploy/docker-compose.lite.yml"]])(
    "C-05 %s backend: read-only root with tmpfs only for /tmp and HOME",
    (file) => {
      const b = block(file, "backend");
      expect(b).toMatch(/read_only: true/);
      expect(b).toMatch(/- \/tmp\n/);
      expect(b).toMatch(/- \/home\/node:mode=1777/);
    },
  );

  it.each([["deploy/docker-compose.yml"], ["deploy/docker-compose.web.yml"]])(
    "C-06 %s store is NOT read-only (ISR writes under .next)",
    (file) => {
      expect(block(file, "store")).not.toMatch(/read_only: true/);
    },
  );
});
