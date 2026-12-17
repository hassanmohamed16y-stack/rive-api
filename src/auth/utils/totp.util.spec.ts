import { createHmac, randomBytes } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { buildOtpauthUri, checkTotpDelta, generateTotpCode, generateTotpSecret } from "./totp.util";

/**
 * Proof that the otplib 12 -> 13 move changed nothing for existing admins.
 * The reference below is written from RFC 4226 / RFC 6238 with Node's own HMAC; it shares no code with otplib.
 */
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 with SHA-1, 6 digits, 30 s step, for a Unix time in seconds. */
function referenceCode(secretBase32: string, unixSeconds: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(unixSeconds / 30)));
  const h = createHmac("sha1", base32Decode(secretBase32)).update(counter).digest();
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 1_000_000).padStart(6, "0");
}

// A secret exactly as otplib 12 made them: 10 random bytes = 16 base32 characters. Codes below were produced by
// otplib 12.0.1 itself (authenticator.clone({ epoch }).generate) before the upgrade and are fixed here.
const LEGACY_SECRET = "IBLESRJJJERBKQZQ";
const LEGACY_CODES: Array<[number, string]> = [
  [59, "493014"],
  [1111111109, "767764"],
  [1700000010, "451597"],
  [2000000000, "954155"],
];

// RFC 6238 Appendix B, SHA-1 secret "12345678901234567890" (the table's 8-digit values, last six digits).
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));
const RFC_VECTORS: Array<[number, string]> = [
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
];

describe("totp.util (otplib 13, behaviour identical to otplib 12)", () => {
  describe("independent reference", () => {
    it.each(RFC_VECTORS)("reference implementation reproduces the RFC 6238 value at t=%i", (t, code) => {
      expect(referenceCode(RFC_SECRET, t)).toBe(code);
    });
  });

  describe("RFC 6238 test vectors", () => {
    it.each(RFC_VECTORS)("accepts the RFC code at t=%i with step offset 0", (t, code) => {
      expect(checkTotpDelta(code, RFC_SECRET, t * 1000)).toBe(0);
      expect(generateTotpCode(RFC_SECRET, t * 1000)).toBe(code);
    });
  });

  describe("secrets stored by the old version keep working (no migration)", () => {
    it("is a 16 character, 10 byte secret (the case otplib 13 refuses by default)", () => {
      expect(LEGACY_SECRET).toHaveLength(16);
      expect(base32Decode(LEGACY_SECRET)).toHaveLength(10);
    });

    it.each(LEGACY_CODES)("accepts the code otplib 12 produced at t=%i", (t, code) => {
      expect(referenceCode(LEGACY_SECRET, t)).toBe(code);
      expect(checkTotpDelta(code, LEGACY_SECRET, t * 1000)).toBe(0);
      expect(generateTotpCode(LEGACY_SECRET, t * 1000)).toBe(code);
    });

    it("tolerates the same secret spellings the old version tolerated (lower case, padding, spaces)", () => {
      const code = "451597";
      const now = 1700000010 * 1000;
      expect(checkTotpDelta(code, LEGACY_SECRET.toLowerCase(), now)).toBe(0);
      expect(checkTotpDelta(code, `${LEGACY_SECRET}====`, now)).toBe(0);
      expect(checkTotpDelta(code, "IBLE SRJJ JERBKQZQ", now)).toBe(0);
    });
  });

  describe("window of one step either side", () => {
    const now = 1700000010 * 1000; // 10 s into its step
    const at = (offsetSteps: number) => referenceCode(LEGACY_SECRET, now / 1000 + offsetSteps * 30);

    it("accepts the current code (0)", () => expect(checkTotpDelta(at(0), LEGACY_SECRET, now)).toBe(0));
    it("accepts the previous step (-1)", () => expect(checkTotpDelta(at(-1), LEGACY_SECRET, now)).toBe(-1));
    it("accepts the next step (+1)", () => expect(checkTotpDelta(at(1), LEGACY_SECRET, now)).toBe(1));
    it("rejects two steps back", () => expect(checkTotpDelta(at(-2), LEGACY_SECRET, now)).toBeNull());
    it("rejects two steps ahead", () => expect(checkTotpDelta(at(2), LEGACY_SECRET, now)).toBeNull());

    it("keeps the same window at every second inside a step (start, middle, last second)", () => {
      for (const second of [0, 1, 15, 29]) {
        const t = 1700000010 - (1700000010 % 30) + second;
        expect(checkTotpDelta(referenceCode(LEGACY_SECRET, t - 30), LEGACY_SECRET, t * 1000)).toBe(-1);
        expect(checkTotpDelta(referenceCode(LEGACY_SECRET, t + 30), LEGACY_SECRET, t * 1000)).toBe(1);
        expect(checkTotpDelta(referenceCode(LEGACY_SECRET, t - 60), LEGACY_SECRET, t * 1000)).toBeNull();
        expect(checkTotpDelta(referenceCode(LEGACY_SECRET, t + 60), LEGACY_SECRET, t * 1000)).toBeNull();
      }
    });

    it("the step number used for replay protection is floor(now/30) + delta, as before", () => {
      const delta = checkTotpDelta(at(-1), LEGACY_SECRET, now) as number;
      expect(Math.floor(now / 1000 / 30) + delta).toBe(Math.floor(now / 1000 / 30) - 1);
    });
  });

  describe("malformed codes are rejected with null, never thrown (otplib 12 behaviour)", () => {
    const now = 1700000010 * 1000;
    it.each([
      ["too short", "12345"],
      ["too long", "1234567"],
      ["empty", ""],
      ["letters", "abcdef"],
      ["inner space", "12 456"],
      ["surrounding space", " 451597"],
      ["full-width digits", "４５１５９７"],
      ["sign", "+51597"],
      ["decimal", "451.97"],
    ])("%s", (_name, code) => {
      expect(checkTotpDelta(code, LEGACY_SECRET, now)).toBeNull();
    });

    it("rejects a non-string code", () => {
      expect(checkTotpDelta(451597 as unknown as string, LEGACY_SECRET, now)).toBeNull();
      expect(checkTotpDelta(undefined as unknown as string, LEGACY_SECRET, now)).toBeNull();
    });

    it("fails closed on a secret that cannot be decoded", () => {
      expect(checkTotpDelta("451597", "!!!not-base32!!!", now)).toBeNull();
      expect(checkTotpDelta("451597", "", now)).toBeNull();
    });

    it("a right code for a different secret is rejected", () => {
      expect(checkTotpDelta(referenceCode(RFC_SECRET, now / 1000), LEGACY_SECRET, now)).toBeNull();
    });
  });

  describe("new secrets and the enrolment link", () => {
    it("generates a valid base32 secret of 20 bytes and a code for it verifies", () => {
      const secret = generateTotpSecret();
      expect(secret).toMatch(/^[A-Z2-7]+$/);
      expect(base32Decode(secret)).toHaveLength(20);
      expect(checkTotpDelta(generateTotpCode(secret), secret)).toBe(0);
    });

    it("generates a different secret every time", () => {
      expect(generateTotpSecret()).not.toBe(generateTotpSecret());
    });

    it("builds the otpauth link with the same fields as before", () => {
      const uri = new URL(buildOtpauthUri("owner+admin@rive.example", "RIVÉ", LEGACY_SECRET));
      expect(uri.protocol).toBe("otpauth:");
      expect(uri.host).toBe("totp");
      expect(decodeURIComponent(uri.pathname)).toBe("/RIVÉ:owner+admin@rive.example");
      expect(uri.searchParams.get("secret")).toBe(LEGACY_SECRET);
      expect(uri.searchParams.get("issuer")).toBe("RIVÉ");
      // otplib 13 leaves out period/digits/algorithm when they are the defaults (30 / 6 / SHA1); authenticator
      // apps assume exactly those defaults, so the enrolment is the same.
      for (const key of ["period", "digits", "algorithm"]) {
        const v = uri.searchParams.get(key);
        if (v !== null) expect({ period: "30", digits: "6", algorithm: "SHA1" }[key]).toBe(v);
      }
    });
  });

  describe("differential check against the independent reference", () => {
    it("agrees with the reference for 300 random old-style secrets, times and offsets", () => {
      let accepted = 0;
      let rejected = 0;
      for (let i = 0; i < 300; i++) {
        const secret = base32Encode(randomBytes(i % 3 === 0 ? 20 : 10));
        const t = 1_000_000_000 + Math.floor(Math.random() * 1_500_000_000);
        const offset = [-3, -2, -1, 0, 1, 2, 3][i % 7];
        const code = referenceCode(secret, t + offset * 30);
        const expected = Math.abs(offset) <= 1 ? offset : null;
        // A code can coincide with another step's code by chance (1 in 10^6); skip those so the test is exact.
        const collides = [-1, 0, 1].some((d) => d !== offset && referenceCode(secret, t + d * 30) === code);
        if (collides) continue;
        expect(checkTotpDelta(code, secret, t * 1000)).toBe(expected);
        if (expected === null) rejected++;
        else accepted++;
      }
      expect(accepted).toBeGreaterThan(100);
      expect(rejected).toBeGreaterThan(50);
    });
  });

  describe("comparison stays timing-safe", () => {
    it("recovery codes are still compared with crypto.timingSafeEqual", () => {
      const src = readFileSync(join(__dirname, "..", "auth.service.ts"), "utf8");
      expect(src).toMatch(/crypto\.timingSafeEqual\(c, stored\)/);
    });

    it("TOTP codes are compared inside otplib 13 with its constant-time comparison", () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const core = require("@otplib/core");
      expect(typeof core.constantTimeEqual).toBe("function");
      expect(core.constantTimeEqual("451597", "451597")).toBe(true);
      expect(core.constantTimeEqual("451597", "451598")).toBe(false);
      const totpSource = readFileSync(require.resolve("@otplib/totp"), "utf8");
      const hotpSource = readFileSync(require.resolve("@otplib/hotp"), "utf8");
      expect(`${totpSource}${hotpSource}`).toMatch(/constantTimeEqual/);
    });
  });
});
