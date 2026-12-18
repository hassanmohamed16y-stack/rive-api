import { createHash } from "crypto";

/** An opaque id must carry enough entropy to be unguessable (the store sends 32 random bytes, base64url = 43 chars). */
export const GUEST_SESSION_ID = /^[A-Za-z0-9_-]{43,128}$/;

export const hashSessionId = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex");

/** The hash of a well-formed X-Guest-Session header value, or undefined when the header is absent or malformed. */
export const guestSessionHashFromHeader = (value: unknown): string | undefined =>
  typeof value === "string" && GUEST_SESSION_ID.test(value) ? hashSessionId(value) : undefined;
