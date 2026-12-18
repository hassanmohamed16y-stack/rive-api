import { createHash } from "crypto";
import { hashGuestToken, isOrderOwnedByActor } from "./order-ownership";

const TOKEN = "c".repeat(64);
const future = new Date(Date.now() + 86_400_000);
const stored = (over: Record<string, unknown> = {}) => ({
  id: "o1",
  userId: null,
  guestAccessTokenHash: hashGuestToken(TOKEN),
  guestAccessTokenExpiresAt: future,
  ...over,
});

describe("guest token hash", () => {
  it("H-01 the hash is the lowercase hex SHA-256 of the UTF-8 token", () => {
    expect(hashGuestToken(TOKEN)).toBe(createHash("sha256").update(TOKEN, "utf8").digest("hex"));
    expect(hashGuestToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
  });

  it("H-02 the right token opens the order; a wrong, empty or missing one does not", () => {
    expect(isOrderOwnedByActor(stored(), { guestAccessToken: TOKEN })).toBe(true);
    expect(isOrderOwnedByActor(stored(), { guestAccessToken: "d".repeat(64) })).toBe(false);
    expect(isOrderOwnedByActor(stored(), { guestAccessToken: "" })).toBe(false);
    expect(isOrderOwnedByActor(stored(), {})).toBe(false);
    expect(isOrderOwnedByActor(stored(), undefined)).toBe(false);
  });

  it("H-03 the stored hash itself is not a usable token", () => {
    expect(isOrderOwnedByActor(stored(), { guestAccessToken: hashGuestToken(TOKEN) })).toBe(false);
  });

  it("H-04 an expired token, or an order with no hash, is refused", () => {
    expect(
      isOrderOwnedByActor(stored({ guestAccessTokenExpiresAt: new Date(Date.now() - 1) }), { guestAccessToken: TOKEN }),
    ).toBe(false);
    expect(isOrderOwnedByActor(stored({ guestAccessTokenHash: null }), { guestAccessToken: TOKEN })).toBe(false);
  });

  it("H-05 a token never opens a signed-in customer's order", () => {
    expect(isOrderOwnedByActor(stored({ userId: "u1" }), { guestAccessToken: TOKEN })).toBe(false);
  });

  it("H-06 a guest browser session opens only the orders it holds, and only while the token has not expired", () => {
    const held = new Set(["o1"]);
    expect(isOrderOwnedByActor(stored(), { guestSessionOrderIds: held })).toBe(true);
    expect(isOrderOwnedByActor(stored({ id: "o2" }), { guestSessionOrderIds: held })).toBe(false);
    expect(
      isOrderOwnedByActor(stored({ guestAccessTokenExpiresAt: new Date(Date.now() - 1) }), {
        guestSessionOrderIds: held,
      }),
    ).toBe(false);
    expect(isOrderOwnedByActor(stored({ userId: "u1" }), { guestSessionOrderIds: held })).toBe(false);
  });
});
