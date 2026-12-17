// eslint-disable-next-line @typescript-eslint/no-require-imports
const { acceptable, classify, licenseOf } = require("../../scripts/sbom-licenses.cjs");

describe("B5 licence check", () => {
  it("SB-1: permissive licences pass", () => {
    for (const l of ["MIT", "Apache-2.0", "ISC", "BSD-3-Clause", "MPL-2.0", "0BSD", "BlueOak-1.0.0"])
      expect(acceptable(l)).toBe(true);
  });
  it("SB-2: copyleft alone is refused", () => {
    for (const l of ["GPL-3.0-only", "AGPL-3.0", "GPL-2.0-or-later", "SSPL-1.0", "BUSL-1.1"])
      expect(acceptable(l)).toBe(false);
  });
  it("SB-3: a dual licence with a permissive option passes", () => {
    expect(acceptable("(MIT OR GPL-3.0-or-later)")).toBe(true);
    expect(acceptable("(GPL-3.0-only OR AGPL-3.0)")).toBe(false);
  });
  it("SB-4: classify counts, flags denied and unknown, and accepts reviewed packages", () => {
    const r = classify([
      { name: "a", version: "1", licenses: [{ license: { id: "MIT" } }] },
      { name: "b", version: "1", licenses: [{ license: { id: "GPL-3.0-only" } }] },
      { name: "c", version: "1" },
      { name: "pause", version: "0.0.1" },
      { name: "d", version: "1", licenses: [{ expression: "(MIT OR GPL-3.0-or-later)" }] },
    ]);
    expect(r.denied).toEqual(["b@1 (GPL-3.0-only)"]);
    expect(r.unknown).toEqual(["c@1"]);
    expect(r.counts.MIT).toBe(1);
    expect(licenseOf({ name: "x" })).toBe("UNKNOWN");
  });
});
