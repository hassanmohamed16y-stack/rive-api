import { uniqueViolationTargets } from "./prisma-error";

describe("uniqueViolationTargets", () => {
  it("reads the Prisma 5/6 shape (meta.target)", () => {
    expect(uniqueViolationTargets({ meta: { target: ["messageId"] } })).toEqual(["messageid"]);
    expect(uniqueViolationTargets({ meta: { target: "WhatsAppMessage_messageId_key" } })).toEqual([
      "whatsappmessage_messageid_key",
    ]);
  });
  it("reads the Prisma 7 driver-adapter shape (index name or fields)", () => {
    const idx = { meta: { driverAdapterError: { cause: { constraint: { index: "WhatsAppMessage_messageId_key" } } } } };
    expect(uniqueViolationTargets(idx)).toEqual(["whatsappmessage_messageid_key"]);
    const fields = { meta: { driverAdapterError: { cause: { constraint: { fields: ["a", "B"] } } } } };
    expect(uniqueViolationTargets(fields)).toEqual(["a", "b"]);
  });
  it("is empty for anything else", () => {
    expect(uniqueViolationTargets(null)).toEqual([]);
    expect(uniqueViolationTargets(new Error("x"))).toEqual([]);
  });
});
