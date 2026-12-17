import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UpdateOrderShippingDto } from "./update-order-shipping.dto";

const check = (trackingUrl: unknown) => validate(plainToInstance(UpdateOrderShippingDto, { trackingUrl }));

describe("UpdateOrderShippingDto.trackingUrl (stored link shown to customers)", () => {
  it.each([
    "javascript:alert(document.cookie)",
    "JaVaScRiPt:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "//evil.example/track",
    "ftp://example.com/x",
    "not a url",
  ])("rejects %s", async (value) => {
    const errors = await check(value);
    expect(errors.some((e) => e.property === "trackingUrl")).toBe(true);
  });

  it.each(["https://bosta.co/track/999", "http://tracker.example.com/t?id=1&x=2"])("accepts %s", async (value) => {
    expect(await check(value)).toEqual([]);
  });

  it("accepts an empty string (clears the link) and an omitted field", async () => {
    expect(await check("")).toEqual([]);
    expect(await validate(plainToInstance(UpdateOrderShippingDto, {}))).toEqual([]);
  });
});
