import { firstValueFrom, of } from "rxjs";
import { StripGuestCredentialsInterceptor } from "../interceptors/strip-guest-credentials.interceptor";
import { stripGuestCredentials } from "./strip-guest-credentials";

describe("RIV-REV-075 guest credential stripping", () => {
  const when = new Date("2026-01-01T00:00:00Z");
  const order = {
    id: "o1",
    userId: null,
    guestAccessToken: "secret-token",
    guestAccessTokenExpiresAt: when,
    createdAt: when,
    items: [{ id: "i1" }],
  };

  it("removes the token and its expiry, keeps everything else (dates intact)", () => {
    const out = stripGuestCredentials(order);
    expect(out).not.toHaveProperty("guestAccessToken");
    expect(out).not.toHaveProperty("guestAccessTokenExpiresAt");
    expect(out).toMatchObject({ id: "o1", userId: null, items: [{ id: "i1" }] });
    expect(out.createdAt).toBe(when);
  });
  it("works through pages, arrays and nested orders, and never mutates the input", () => {
    const page = { data: [order, { nested: order }], meta: { total: 2 } };
    const out = stripGuestCredentials(page);
    expect(JSON.stringify(out)).not.toContain("secret-token");
    expect(order.guestAccessToken).toBe("secret-token");
  });
  it("passes null and primitives through", () => {
    expect(stripGuestCredentials(null)).toBeNull();
    expect(stripGuestCredentials("x")).toBe("x");
  });
  it("the interceptor strips whatever a handler returns", async () => {
    const out = await firstValueFrom(
      new StripGuestCredentialsInterceptor().intercept({} as never, { handle: () => of({ data: [order] }) }),
    );
    expect(JSON.stringify(out)).not.toContain("secret-token");
  });
});
