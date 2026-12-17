/** Argument parsing for `npm run reset-admin` (P2b-S3-007). Pure, so it is unit tested. */
export interface ResetAdminArgs {
  email: string;
  password: string;
}

const MIN_PASSWORD_LENGTH = 12;

/**
 * Usage:  npm run reset-admin -- <email> [<password>]      (prefer ADMIN_INITIAL_PASSWORD in the environment: argv is visible in `ps`)
 * - The first non-flag argument is the e-mail and MUST contain "@". It is never taken for a password (and a password is never
 *   taken for an e-mail, which used to create an admin account named after its own password).
 * - There is no built-in default password: without an argument or ADMIN_INITIAL_PASSWORD the command stops.
 */
export function parseResetAdminArgs(argv: string[], env: Record<string, string | undefined>): ResetAdminArgs {
  const positional = argv.filter((a) => !a.startsWith("--"));
  const first = positional[0];
  if (first !== undefined && !first.includes("@")) {
    throw new Error(
      "The first argument must be the account e-mail (it contains @). Usage: reset-admin <email> [<password>]",
    );
  }
  // A8: no built-in address. The account is named by the argument, ADMIN_EMAIL or the SEED_ADMIN_EMAIL the first admin was created with.
  const emailSource = first ?? env.ADMIN_EMAIL ?? env.SEED_ADMIN_EMAIL;
  if (!emailSource || !emailSource.includes("@")) {
    throw new Error(
      "No e-mail: pass it as the first argument or set ADMIN_EMAIL / SEED_ADMIN_EMAIL (there is no default address).",
    );
  }
  const email = emailSource.trim().toLowerCase();
  const password = positional[1] || env.ADMIN_INITIAL_PASSWORD;
  if (!password) {
    throw new Error(
      "No password: pass it as the second argument or set ADMIN_INITIAL_PASSWORD (there is no default password).",
    );
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  return { email, password };
}
