import * as fs from "fs";
import * as path from "path";

/**
 * The server folders keep the old plain names (rive-backend, rive-admin, rive-store) but the GitHub repositories are
 * rive-api, rive-dashboard and rive-storefront. The bootstrap scripts must clone the real repositories, with no suffix by default.
 */
const deploy = path.join(__dirname, "..", "..", "deploy");
const read = (name: string) => fs.readFileSync(path.join(deploy, name), "utf8");

describe("deploy scripts clone the current repositories", () => {
  it.each(["setup.sh", "setup-lite.sh", "add-web.sh"])("%s has no default repository suffix", (file) => {
    const text = read(file);
    expect(text).toMatch(/REPO_SUFFIX="\$\{RIVE_REPO_SUFFIX:-\}"/);
    expect(text).not.toMatch(/RIVE_REPO_SUFFIX--/);
  });

  it.each(["setup.sh", "add-web.sh"])("%s maps the server folders to the GitHub repositories", (file) => {
    const text = read(file);
    expect(text).toContain("rive-backend) echo rive-api");
    expect(text).toContain("rive-admin) echo rive-dashboard");
    expect(text).toContain("rive-store) echo rive-storefront");
  });

  it("setup-lite.sh clones rive-api", () => {
    expect(read("setup-lite.sh")).toContain("/rive-api${REPO_SUFFIX}.git");
  });

  it("no deploy script names a retired repository", () => {
    for (const file of fs.readdirSync(deploy).filter((f) => f.endsWith(".sh"))) {
      expect(read(file)).not.toMatch(/rive-(backend|admin|store)-2\b/);
    }
  });
});
