import { softDeleteMethods, softDeleteReadHook } from "./soft-delete.extension";

/** Unit level: what the rules do to the arguments. The real-database proof is soft-delete.db.integration.spec.ts. */
describe("soft-delete rules (client extension)", () => {
  const run = async (model: string, operation: string, args: unknown) => {
    const query = jest.fn().mockResolvedValue("ok");
    await softDeleteReadHook({ model, operation, args, query });
    return query.mock.calls[0][0];
  };

  it.each([
    "findUnique",
    "findUniqueOrThrow",
    "findFirst",
    "findFirstOrThrow",
    "findMany",
    "count",
    "aggregate",
    "groupBy",
  ])("%s on Product, Order and User gets deletedAt: null added to where", async (op) => {
    for (const model of ["Product", "Order", "User"]) {
      expect(await run(model, op, { where: { id: "1" } })).toEqual({ where: { id: "1", deletedAt: null } });
    }
  });

  it("adds a where when the call has none", async () => {
    expect(await run("User", "findMany", undefined)).toEqual({ where: { deletedAt: null } });
  });

  it("includeDeleted: true skips the filter and is not passed on", async () => {
    expect(await run("Order", "findMany", { where: { id: "1" }, includeDeleted: true })).toEqual({
      where: { id: "1" },
    });
  });

  it("leaves other models and writes (update, create) untouched", async () => {
    expect(await run("Category", "findMany", { where: { id: "1" } })).toEqual({ where: { id: "1" } });
    expect(await run("Product", "update", { where: { id: "1" }, data: {} })).toEqual({ where: { id: "1" }, data: {} });
  });

  it("delete becomes update with deletedAt (keeping where and select)", async () => {
    const update = jest.fn().mockResolvedValue({});
    await softDeleteMethods().delete.call({ $name: "Product", update } as never, {
      where: { id: "p" },
      select: { id: true },
    });
    expect(update).toHaveBeenCalledWith({
      where: { id: "p" },
      select: { id: true },
      data: { deletedAt: expect.any(Date) },
    });
  });

  it("deleteMany becomes updateMany with deletedAt, and an empty where when none", async () => {
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    await softDeleteMethods().deleteMany.call({ $name: "Order", updateMany } as never, undefined);
    expect(updateMany).toHaveBeenCalledWith({ where: {}, data: { deletedAt: expect.any(Date) } });
  });
});
