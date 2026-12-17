/**
 * R5-01 against a real PostgreSQL: the customers export applies `search` and `tier` like the customers list.
 * Runs only with RUN_DATABASE_INTEGRATION_TESTS=true and a DISPOSABLE DATABASE_URL. Synthetic rows, removed after.
 */
import { OrderStatus, PaymentMethod, PaymentStatus, UserRole } from "../generated/prisma/client";
import { ExportService, MAX_EXPORT_ROWS } from "./export.service";
import { CustomersService } from "../customers/customers.service";
import { createPrismaClient } from "../prisma/client-factory";

const describeWithDatabase =
  process.env.RUN_DATABASE_INTEGRATION_TESTS === "true" && process.env.DATABASE_URL ? describe : describe.skip;

describeWithDatabase("R5-01 customers export on PostgreSQL", () => {
  const prisma = createPrismaClient();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new ExportService(prisma as never, audit as never);
  const list = new CustomersService(prisma as never, audit as never, { sendEmail: jest.fn() } as never);
  const tag = `cx${Date.now()}`;
  const ids: string[] = [];

  const mk = async (name: string, spent: number | null) => {
    const u = await prisma.user.create({
      data: {
        email: `${tag}-${name}@example.com`,
        fullName: `${tag} ${name}`,
        passwordHash: "x",
        role: UserRole.CUSTOMER,
      },
    });
    ids.push(u.id);
    if (spent !== null) {
      await prisma.order.create({
        data: {
          orderNumber: `${tag}-${name}`,
          userId: u.id,
          status: OrderStatus.PAID,
          paymentStatus: PaymentStatus.PAID,
          paymentMethod: PaymentMethod.ONLINE,
          subtotal: spent,
          totalAmount: spent,
          customerName: name,
          shippingCity: "Cairo",
          shippingPhone: "+201000000000",
        },
      });
    }
  };

  beforeAll(async () => {
    await prisma.$connect();
    await mk("vip", 12000);
    await mk("regular", 3000);
    await mk("fresh", null);
  });

  afterAll(async () => {
    await prisma.order.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
  });

  const emails = (buffer: Buffer) =>
    buffer
      .toString("utf8")
      .split("\n")
      .filter((l) => l.includes(`${tag}-`));

  it("search finds the same customers as the list does, any case", async () => {
    const res = await service.exportCustomers({ format: "csv", search: tag.toUpperCase() }, "a");
    expect(emails(res.buffer)).toHaveLength(3);
    const exported = await service.exportCustomers({ format: "csv", search: `${tag} vip` }, "a");
    expect(emails(exported.buffer)).toHaveLength(1);
    const listed = await list.findAll({ search: `${tag} vip` } as never);
    expect(listed.data.map((c: { email: string }) => c.email)).toEqual([`${tag}-vip@example.com`]);
  });

  it.each([
    ["VIP", ["vip"]],
    ["REGULAR", ["regular"]],
    ["NEW", ["fresh"]],
  ])("tier %s matches the list's tier", async (tier, names) => {
    const res = await service.exportCustomers({ format: "csv", search: tag, tier: tier as "VIP" }, "a");
    expect(
      emails(res.buffer)
        .map((l) => (l.match(new RegExp(`${tag}-(\\w+)@`)) ?? [])[1])
        .sort(),
    ).toEqual([...names].sort());
    const listed = await list.findAll({ search: tag, tier } as never);
    expect(
      listed.data.map((c: { email: string }) => c.email.replace(`${tag}-`, "").replace("@example.com", "")).sort(),
    ).toEqual([...names].sort());
    expect(res.totalMatched).toBe(names.length);
  });

  it("a search that matches nobody gives zero and an empty (header only) file", async () => {
    const res = await service.exportCustomers({ format: "csv", search: `${tag}-nobody` }, "a");
    expect(res).toMatchObject({ totalMatched: 0, count: 0, truncated: false });
    expect(emails(res.buffer)).toHaveLength(0);
  });

  it("no filter: every customer (the cap is only a ceiling)", async () => {
    const res = await service.exportCustomers({ format: "csv" }, "a");
    expect(res.totalMatched).toBeGreaterThanOrEqual(3);
    expect(res.count).toBeLessThanOrEqual(MAX_EXPORT_ROWS);
  });
});
