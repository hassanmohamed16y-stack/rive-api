import { EGYPT_GOVERNORATES, addInactiveGovernorates } from "../../prisma/governorates";

describe("addInactiveGovernorates", () => {
  it("lists the 27 governorates once each", () => {
    expect(EGYPT_GOVERNORATES).toHaveLength(27);
    expect(new Set(EGYPT_GOVERNORATES).size).toBe(27);
  });

  it("creates only the missing ones, switched off with a 0 fee, and never edits existing zones", async () => {
    const existing = new Set(["القاهرة"]);
    const create = jest.fn().mockResolvedValue({});
    const update = jest.fn();
    const prisma: any = {
      shippingZone: {
        findUnique: jest.fn(({ where }) => Promise.resolve(existing.has(where.cityLabel) ? { id: "x" } : null)),
        create,
        update,
        upsert: update,
      },
    };

    const created = await addInactiveGovernorates(prisma);

    expect(created).toBe(26);
    expect(update).not.toHaveBeenCalled();
    for (const [{ data }] of create.mock.calls) {
      expect(data.isActive).toBe(false);
      expect(data.price).toBe(0);
    }
    expect(create.mock.calls.some(([{ data }]) => data.cityLabel === "القاهرة")).toBe(false);
  });
});
