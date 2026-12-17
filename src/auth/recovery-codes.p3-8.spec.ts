/** P3 batch 3.8, P2-B-002: recovery codes are >= 80 bits and stored as a keyed HMAC; codes issued before still work. */
import * as crypto from "crypto";
import { AuthService } from "./auth.service";

const KEY_A = crypto.randomBytes(32).toString("hex");
const KEY_B = crypto.randomBytes(32).toString("hex");

function service(rows: Array<{ id: string; codeHash: string }> = []) {
  const s = Object.create(AuthService.prototype) as any;
  s.prisma = { twoFactorRecoveryCode: { findMany: jest.fn().mockResolvedValue(rows) } };
  return s;
}

describe("P2-B-002 recovery codes", () => {
  const saved = process.env.TWO_FACTOR_ENCRYPTION_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.TWO_FACTOR_ENCRYPTION_KEY;
    else process.env.TWO_FACTOR_ENCRYPTION_KEY = saved;
  });

  it("new codes carry at least 80 bits (20 hex characters) and are unique", () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = KEY_A;
    const { plainText } = service().generateRecoveryCodes();
    expect(plainText).toHaveLength(10);
    expect(new Set(plainText).size).toBe(10);
    for (const c of plainText) expect(c).toMatch(/^[0-9A-F]{20}$/);
  });

  it("stored hashes are keyed: not a plain SHA-256 of the code, and different under another key", () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = KEY_A;
    const a = service().generateRecoveryCodes();
    expect(a.hashes[0]).not.toBe(crypto.createHash("sha256").update(a.plainText[0]).digest("hex"));
    process.env.TWO_FACTOR_ENCRYPTION_KEY = KEY_B;
    const hashedUnderB = (service() as any).hashRecoveryCode(a.plainText[0]);
    expect(hashedUnderB).not.toBe(a.hashes[0]);
  });

  it("a new code is accepted (case and spaces ignored)", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = KEY_A;
    const gen = service().generateRecoveryCodes();
    const s = service(gen.hashes.map((h: string, i: number) => ({ id: `r${i}`, codeHash: h })));
    const hit = await s.findMatchingRecoveryCode("u1", ` ${gen.plainText[3].toLowerCase()} `);
    expect(hit?.id).toBe("r3");
    expect(await s.findMatchingRecoveryCode("u1", "0".repeat(20))).toBeNull();
  });

  it("a legacy code (10 hex characters, plain SHA-256) issued before this change still works", async () => {
    process.env.TWO_FACTOR_ENCRYPTION_KEY = KEY_A;
    const legacy = "AB12CD34EF";
    const row = { id: "old1", codeHash: crypto.createHash("sha256").update(legacy).digest("hex") };
    const hit = await service([row]).findMatchingRecoveryCode("u1", legacy);
    expect(hit?.id).toBe("old1");
  });
});
