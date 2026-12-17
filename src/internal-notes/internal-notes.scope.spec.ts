import "reflect-metadata";
import { ValidationPipe } from "@nestjs/common";
import { INTERNAL_NOTES_MAX, InternalNotesService } from "./internal-notes.service";
import { CreateInternalNoteDto } from "./dto/create-internal-note.dto";
import { ListInternalNotesQueryDto } from "./dto/list-internal-notes-query.dto";

/** P2b-S2-12: internal notes have a narrow entity scope, a per-entity permission and a bounded list. */
describe("internal notes scope (P2b-S2-12)", () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const orderStaff = { roleName: "support", permissions: ["orders.view", "orders.notes"] };
  const customerStaff = {
    roleName: "crm",
    permissions: ["orders.view", "orders.notes", "customers.view", "customers.edit"],
  };
  const note = (entityType: string) => ({ id: "n1", entityType, entityId: "e1", content: "x" });

  const build = (existing = note("Order")) => {
    const prisma: any = {
      internalNote: {
        create: jest.fn(async ({ data }: any) => ({ id: "n1", ...data })),
        findMany: jest.fn(async () => []),
        findUnique: jest.fn(async () => existing),
        update: jest.fn(async () => existing),
        delete: jest.fn(async () => existing),
      },
    };
    const audit: any = { record: jest.fn() };
    return { service: new InternalNotesService(prisma, audit), prisma };
  };

  it("only Order and User can be an entityType (no arbitrary strings)", async () => {
    const make = (entityType: string) =>
      pipe.transform({ content: "hi", entityType, entityId: "e1" }, { type: "body", metatype: CreateInternalNoteDto });
    await expect(make("Order")).resolves.toBeDefined();
    await expect(make("User")).resolves.toBeDefined();
    await expect(make("Product")).rejects.toThrow();
    await expect(make("ApiKey")).rejects.toThrow();
  });

  it("the list always needs both entityType and entityId", async () => {
    const q = (v: unknown) => pipe.transform(v, { type: "query", metatype: ListInternalNotesQueryDto });
    await expect(q({})).rejects.toThrow();
    await expect(q({ entityType: "Order" })).rejects.toThrow();
    await expect(q({ entityType: "Order", entityId: "o1" })).resolves.toBeDefined();
  });

  it("order staff cannot read, create, edit or delete a customer note", async () => {
    const { service, prisma } = build(note("User"));
    await expect(service.findAll("User", "u1", orderStaff)).rejects.toThrow(/customers\.view/);
    await expect(
      service.create({ content: "x", entityType: "User", entityId: "u1" }, "s1", orderStaff),
    ).rejects.toThrow(/customers\.edit/);
    await expect(service.findOne("n1", orderStaff)).rejects.toThrow(/customers\.view/);
    await expect(service.update("n1", { content: "y" } as any, "s1", orderStaff)).rejects.toThrow(/customers\.edit/);
    await expect(service.remove("n1", "s1", orderStaff)).rejects.toThrow(/customers\.edit/);
    expect(prisma.internalNote.create).not.toHaveBeenCalled();
    expect(prisma.internalNote.update).not.toHaveBeenCalled();
    expect(prisma.internalNote.delete).not.toHaveBeenCalled();
  });

  it("staff with the customer permissions, and full_admin, can use customer notes; order notes stay open to order staff", async () => {
    const { service } = build(note("User"));
    await expect(service.findAll("User", "u1", customerStaff)).resolves.toEqual([]);
    await expect(service.findAll("User", "u1", { roleName: "full_admin" })).resolves.toEqual([]);
    const orders = build(note("Order"));
    await expect(orders.service.findAll("Order", "o1", orderStaff)).resolves.toEqual([]);
    await expect(orders.service.update("n1", { content: "y" } as any, "s1", orderStaff)).resolves.toBeDefined();
  });

  it("the list is bounded", async () => {
    const { service, prisma } = build();
    await service.findAll("Order", "o1", orderStaff);
    expect(prisma.internalNote.findMany.mock.calls[0][0]).toMatchObject({
      where: { entityType: "Order", entityId: "o1" },
      take: INTERNAL_NOTES_MAX,
    });
  });
});
