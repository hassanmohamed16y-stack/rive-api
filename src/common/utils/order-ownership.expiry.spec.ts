import { GUEST_TOKEN_TTL_DAYS, guestTokenExpiryFrom, hashGuestToken, isOrderOwnedByActor } from "./order-ownership";

const T = "a".repeat(64);
const guestOrder = (expires?: Date | null) => ({
  userId: null,
  guestAccessTokenHash: hashGuestToken(T),
  guestAccessTokenExpiresAt: expires,
});
const now = new Date("2026-11-16T12:00:00Z");

describe("guest token expiry (campaign 2)", () => {
  it("E-01 a valid token works until its expiry and not a millisecond after", () => {
    const exp = new Date(now.getTime() + 1000);
    expect(isOrderOwnedByActor(guestOrder(exp), { guestAccessToken: T }, now)).toBe(true);
    expect(isOrderOwnedByActor(guestOrder(exp), { guestAccessToken: T }, new Date(exp.getTime() - 1))).toBe(true);
    expect(isOrderOwnedByActor(guestOrder(exp), { guestAccessToken: T }, exp)).toBe(false); // the expiry instant itself is already expired
    expect(isOrderOwnedByActor(guestOrder(exp), { guestAccessToken: T }, new Date(exp.getTime() + 1))).toBe(false);
  });

  it("E-02 an expired token is refused even with the right value; a wrong token is refused either way", () => {
    const past = new Date(now.getTime() - 86_400_000);
    expect(isOrderOwnedByActor(guestOrder(past), { guestAccessToken: T }, now)).toBe(false);
    expect(
      isOrderOwnedByActor(guestOrder(new Date(now.getTime() + 86_400_000)), { guestAccessToken: "b".repeat(64) }, now),
    ).toBe(false);
  });

  it("E-03 P2-B-004: a token with no expiry date is treated as expired (the owner confirmed there is no legacy data to protect)", () => {
    expect(isOrderOwnedByActor(guestOrder(null), { guestAccessToken: T }, now)).toBe(false);
    expect(isOrderOwnedByActor(guestOrder(undefined), { guestAccessToken: T }, now)).toBe(false);
    expect(
      isOrderOwnedByActor({ userId: null, guestAccessTokenHash: hashGuestToken(T) }, { guestAccessToken: T }, now),
    ).toBe(false);
    // a dated token still works
    expect(isOrderOwnedByActor(guestOrder(new Date(now.getTime() + 1000)), { guestAccessToken: T }, now)).toBe(true);
  });

  it("E-04 expiry never affects a signed-in owner, and an expired guest token cannot be used by a signed-in stranger", () => {
    expect(
      isOrderOwnedByActor(
        { userId: "u1", guestAccessTokenHash: null, guestAccessTokenExpiresAt: new Date(0) },
        { userId: "u1" },
        now,
      ),
    ).toBe(true);
    expect(
      isOrderOwnedByActor(
        { userId: "u1", guestAccessTokenHash: hashGuestToken(T), guestAccessTokenExpiresAt: null },
        { userId: "u2", guestAccessToken: T },
        now,
      ),
    ).toBe(false);
  });

  it("E-05 new orders get exactly the documented lifetime", () => {
    expect(GUEST_TOKEN_TTL_DAYS).toBe(90);
    expect(guestTokenExpiryFrom(now).getTime() - now.getTime()).toBe(90 * 86_400_000);
  });
});
