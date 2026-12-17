/**
 * Fields of a User row that must never leave the server (API responses, logs, req.user).
 * The single list used by every service that returns users, so a new secret column only
 * needs adding here. A spec scans every GET route for these keys.
 */
export const SENSITIVE_USER_FIELDS = [
  "passwordHash",
  "emailVerificationToken",
  "emailVerificationExpiresAt",
  "passwordResetToken",
  "passwordResetExpiresAt",
  "failedLoginAttempts",
  "lockedUntil",
  "twoFactorFailedAttempts",
  "twoFactorSecretEnc",
  "twoFactorLastUsedStep",
] as const;

export type SensitiveUserField = (typeof SENSITIVE_USER_FIELDS)[number];

export function toSafeUser<T extends object>(user: T): Omit<T, SensitiveUserField> {
  const copy = { ...user } as Record<string, unknown>;
  for (const field of SENSITIVE_USER_FIELDS) delete copy[field];
  return copy as Omit<T, SensitiveUserField>;
}
