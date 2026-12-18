import { createHash } from "crypto";
import { timingSafeStringEqual } from "./timing-safe-compare";

/** SHA-256 (lowercase hex) of a guest access token: the only form of the token that is ever stored. */
export const hashGuestToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/**
 * Determines whether an actor (authenticated user or guest) owns an order,
 * without any ADMIN bypass - callers are responsible for allowing ADMIN
 * access before invoking this check.
 *
 * An order is owned either by the authenticated user that placed it, or -
 * for guest orders (`userId === null`) - by whoever presents the matching
 * guest access token (its hash is compared with the stored hash, timing-safe), or by a guest browser session that holds the order
 * (`guestSessionOrderIds`, filled in by OrdersService.withGuestSessionGrant), as long as the token has not expired.
 */
/** How long a guest access token works after the order is placed. */
export const GUEST_TOKEN_TTL_DAYS = 90;
export const guestTokenExpiryFrom = (from: Date = new Date()): Date =>
  new Date(from.getTime() + GUEST_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

export function isOrderOwnedByActor(
  order: {
    id?: string;
    userId: string | null;
    guestAccessTokenHash?: string | null;
    guestAccessTokenExpiresAt?: Date | null;
  },
  actor?: { userId?: string; guestAccessToken?: string; guestSessionOrderIds?: ReadonlySet<string> },
  now: Date = new Date(),
): boolean {
  const isUserOwner = order.userId !== null && order.userId === actor?.userId;
  // P2-B-004: a token with no expiry date (NULL/absent) is treated as expired - every token is issued with one
  // (guestTokenExpiryFrom), and the owner confirmed no legacy data exists. A past expiry never matches either.
  const notExpired = !!order.guestAccessTokenExpiresAt && order.guestAccessTokenExpiresAt.getTime() > now.getTime();
  const presented =
    typeof actor?.guestAccessToken === "string" && actor.guestAccessToken ? actor.guestAccessToken : undefined;
  // What was presented is always hashed, and the comparison itself is timing-safe.
  const tokenMatches =
    presented !== undefined && timingSafeStringEqual(order.guestAccessTokenHash, hashGuestToken(presented));
  const sessionHolds = !!order.id && !!actor?.guestSessionOrderIds?.has(order.id) && !!order.guestAccessTokenHash;
  const isGuestOwner = order.userId === null && notExpired && (tokenMatches || sessionHolds);

  return isUserOwner || isGuestOwner;
}

/** Who is asking about an order: ownership material plus the staff authority taken from the authenticated user. */
export interface OrderActor {
  userId?: string;
  /** The legacy account-type flag. NEVER used to authorise access (RIV-REV-074); kept only so callers can pass `req.user` fields through. */
  role?: string;
  guestAccessToken?: string;
  /** SHA-256 of the opaque guest browser session id (X-Guest-Session), when one was sent. */
  guestSessionHash?: string;
  /** Orders this guest browser session holds; set by OrdersService.withGuestSessionGrant, never by a caller. */
  guestSessionOrderIds?: ReadonlySet<string>;
  roleName?: string;
  permissions?: readonly string[];
}

/**
 * RIV-REV-074: staff may reach an order they do not own only through an explicit permission
 * (full_admin has every permission). The legacy `role === "ADMIN"` flag alone grants nothing:
 * a staff account with no order permission is treated like any other stranger.
 */
export function mayAccessAnyOrder(actor: OrderActor | undefined, permission: string): boolean {
  if (!actor) return false;
  return actor.roleName === "full_admin" || (actor.permissions ?? []).includes(permission);
}

/** Builds the actor from `req.user` (as set by the JWT strategy) and the guest token header. */
export function orderActorFromUser(
  user: { userId?: string; role?: string; roleName?: string; permissions?: readonly string[] } | undefined,
  guestAccessToken?: string,
  guestSessionHash?: string,
): OrderActor {
  return {
    userId: user?.userId,
    role: user?.role,
    roleName: user?.roleName,
    permissions: user?.permissions,
    guestAccessToken,
    guestSessionHash,
  };
}
