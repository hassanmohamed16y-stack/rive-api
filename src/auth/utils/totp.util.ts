import { createHmac, randomBytes } from "crypto";
import {
  createBase32Plugin,
  createCryptoPlugin,
  createGuardrails,
  generateSecret as generateRandomSecret,
} from "@otplib/core";
import { generateSync, verifySync } from "@otplib/totp";
import { generateTOTP } from "@otplib/uri";

/**
 * The only place that talks to otplib (2FA codes). Parameters are fixed to what the app has always used:
 * RFC 6238, SHA-1, 6 digits, 30 second step, and a tolerance of one step either side (delta -1, 0 or +1).
 *
 * Why the scoped packages and not the `otplib` umbrella package: the umbrella's entry file always loads the
 * default plugins (`@scure/base`, `@noble/hashes`), which are ES-module-only. This app is CommonJS and Jest 30 on
 * Node 22 cannot load them. The scoped packages are CommonJS and take the plugins as input, so HMAC and random
 * bytes come from Node's own `crypto`, and the base32 codec below is checked in the spec against an independent
 * implementation. Tests and production run the same code.
 *
 * Existing admins hold secrets made by otplib 12, which were 10 bytes (16 base32 characters). otplib 13 refuses
 * anything under 16 bytes unless the guardrail is lowered, so it is lowered here. Without that line every
 * existing admin would be locked out of 2FA. New secrets are 20 bytes (the RFC recommendation).
 */
export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** One step each side, expressed in seconds for otplib 13 (the old "window: 1"). */
const TOTP_TOLERANCE_SECONDS = TOTP_STEP_SECONDS;
const LEGACY_MIN_SECRET_BYTES = 10;
const GUARDRAILS = createGuardrails({ MIN_SECRET_BYTES: LEGACY_MIN_SECRET_BYTES });
const CODE_FORMAT = /^[0-9]{6}$/;

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const base32 = createBase32Plugin({
  name: "rive-base32",
  encode: (data: Uint8Array): string => {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of data) {
      value = (value << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
    return out;
  },
  decode: (text: string): Uint8Array => {
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const ch of text) {
      const index = B32_ALPHABET.indexOf(ch);
      if (index === -1) throw new Error("Invalid base32 character");
      value = (value << 5) | index;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return Uint8Array.from(out);
  },
});

const crypto = createCryptoPlugin({
  name: "node-crypto-sha1",
  algorithms: ["sha1"],
  hmac: (algorithm, key, data) => new Uint8Array(createHmac(algorithm, key).update(data).digest()),
  randomBytes: (length) => new Uint8Array(randomBytes(length)),
});

export function generateTotpSecret(): string {
  return generateRandomSecret({ crypto, base32 });
}

export function buildOtpauthUri(email: string, issuer: string, secret: string): string {
  return generateTOTP({
    issuer,
    label: email,
    secret,
    algorithm: "sha1",
    digits: TOTP_DIGITS,
    period: TOTP_STEP_SECONDS,
  });
}

/** Same leniency as otplib 12: case, spaces and "=" padding in a stored secret do not matter. */
function normaliseSecret(secret: string): string {
  return secret.replace(/[\s=]/g, "").toUpperCase();
}

/**
 * Returns the step offset (-1, 0 or +1) of a valid code, or null.
 * Fails closed: a code that is not exactly six ASCII digits, or a secret that cannot be used, returns null
 * (otplib 13 throws for those; version 12 returned null, and callers rely on null).
 * The comparison inside otplib 13 is constant-time.
 * `nowMs` exists for tests only.
 */
export function checkTotpDelta(code: string, secret: string, nowMs: number = Date.now()): number | null {
  if (typeof code !== "string" || !CODE_FORMAT.test(code)) return null;
  try {
    const result = verifySync({
      secret: normaliseSecret(secret),
      token: code,
      epoch: Math.floor(nowMs / 1000),
      epochTolerance: TOTP_TOLERANCE_SECONDS,
      algorithm: "sha1",
      digits: TOTP_DIGITS,
      period: TOTP_STEP_SECONDS,
      guardrails: GUARDRAILS,
      crypto,
      base32,
    });
    return result.valid ? (result.delta ?? 0) : null;
  } catch {
    return null;
  }
}

/** For tests only: the code for a secret at a given time. */
export function generateTotpCode(secret: string, nowMs: number = Date.now()): string {
  return generateSync({
    secret: normaliseSecret(secret),
    epoch: Math.floor(nowMs / 1000),
    algorithm: "sha1",
    digits: TOTP_DIGITS,
    period: TOTP_STEP_SECONDS,
    guardrails: GUARDRAILS,
    crypto,
    base32,
  });
}
