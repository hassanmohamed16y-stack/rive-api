/**
 * R5-01 backend side: GET /admin/customers/export takes the same `search` and `tier` filters as the customers
 * list, says when the file holds fewer rows than matched, and keeps the "all customers" request unchanged.
 */
import { BadRequestException, ValidationPipe } from "@nestjs/common";
import { OrderStatus, PaymentStatus, UserRole } from "../generated/prisma/client";
import { PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { calculateCustomerTier, customerTotalSpent } from "../customers/customers.constants";
import { ExportCustomersQueryDto } from "./dto/export-customers-query.dto";
import { CustomersExportController } from "./export.controller";
import { ExportService, MAX_EXPORT_ROWS } from "./export.service";
import { queryCustomerIdsByTier } from "../customers/customer-tier-query";

// RIV-REV-003: the tier is decided by SQL (customer-tier-query.ts, proven against real PostgreSQL in
// customer-tier-query.db.integration.spec.ts). These plumbing tests replace it with an in-memory oracle that applies the
// documented definition (calculateCustomerTier(customerTotalSpent(...))) to the fixture users.
jest.mock("../customers/customer-tier-query", () => ({ queryCustomerIdsByTier: jest.fn() }));

const pipe = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
  forbidUnknownValues: true,
  stopAtFirstError: true,
});
const parse = (q: unknown) => pipe.transform(q, { type: "query", metatype: ExportCustomersQueryDto });

const user = (id: string, spent: number | null, extra: Record<string, unknown> = {}) => ({
  id,
  fullName: `Name ${id}`,
  email: `${id}@example.com`,
  role: UserRole.CUSTOMER,
  emailVerifiedAt: null,
  createdAt: new Date("2026-02-01T00:00:00Z"),
  orders: spent === null ? [] : [{ totalAmount: spent, paymentStatus: PaymentStatus.PAID, status: OrderStatus.PAID }],
  ...extra,
});

function build(users: ReturnType<typeof user>[]) {
  (queryCustomerIdsByTier as jest.Mock).mockImplementation(
    async (_db: unknown, o: { tier: string; search?: string; take: number }) => {
      const text = o.search?.trim().toLowerCase();
      const matched = users.filter(
        (u) =>
          calculateCustomerTier(customerTotalSpent(u.orders)) === o.tier &&
          (!text || u.fullName.toLowerCase().includes(text) || u.email.toLowerCase().includes(text)),
      );
      return { ids: matched.slice(0, o.take).map((u) => u.id), total: matched.length };
    },
  );
  const prisma = {
    user: {
      findMany: jest.fn().mockImplementation(async (args: { take?: number; where?: { id?: { in: string[] } } }) => {
        const inIds = args.where?.id?.in;
        const rows = inIds ? users.filter((u) => inIds.includes(u.id)) : users;
        return args.take ? rows.slice(0, args.take) : rows;
      }),
      count: jest.fn().mockResolvedValue(users.length),
    },
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return { prisma, audit, service: new ExportService(prisma as never, audit as never) };
}

describe("customers export filters (R5-01)", () => {
  it("no filter: exactly the old query (every customer, newest first, capped) and the answer says how many", async () => {
    const { service, prisma } = build([user("a", 5000), user("b", 10)]);
    const res = await service.exportCustomers({ format: "csv" }, "admin-1");
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { role: UserRole.CUSTOMER }, take: MAX_EXPORT_ROWS }),
    );
    expect(res).toMatchObject({ totalMatched: 2, count: 2, truncated: false });
    expect(res.buffer.toString("utf8")).toContain("a@example.com");
  });

  it("search uses the same rule as the list (name or e-mail contains, any case) and is trimmed", async () => {
    const { service, prisma } = build([user("a", 1)]);
    await service.exportCustomers({ format: "csv", search: "  Mona " }, "admin-1");
    expect(prisma.user.count).toHaveBeenCalledWith({
      where: {
        role: UserRole.CUSTOMER,
        OR: [
          { fullName: { contains: "Mona", mode: "insensitive" } },
          { email: { contains: "Mona", mode: "insensitive" } },
        ],
      },
    });
  });

  it("an empty or blank search is no search", async () => {
    const { service, prisma } = build([user("a", 1)]);
    await service.exportCustomers({ format: "csv", search: "   " }, "admin-1");
    expect(prisma.user.count).toHaveBeenCalledWith({ where: { role: UserRole.CUSTOMER } });
  });

  it("tier: only customers of that tier (by what they paid), VIP, REGULAR and NEW", async () => {
    const users = [user("vip", 12000), user("reg", 2500), user("new", 50), user("none", null)];
    for (const [tier, expected] of [
      ["VIP", ["vip"]],
      ["REGULAR", ["reg"]],
      ["NEW", ["new", "none"]],
    ] as const) {
      const { service } = build(users);
      const res = await service.exportCustomers({ format: "csv", tier }, "admin-1");
      const text = res.buffer.toString("utf8");
      for (const id of ["vip", "reg", "new", "none"]) {
        expect(text.includes(`${id}@example.com`)).toBe((expected as readonly string[]).includes(id));
      }
      expect(res.totalMatched).toBe(expected.length);
    }
  });

  it("tier and search together narrow the same way; unpaid orders do not count towards the tier", async () => {
    const unpaid = user("unpaid", null, {
      orders: [{ totalAmount: 20000, paymentStatus: PaymentStatus.PENDING, status: OrderStatus.PENDING }],
    });
    const { service, prisma } = build([user("vip1", 15000), unpaid]);
    const res = await service.exportCustomers({ format: "csv", tier: "VIP", search: "vip" }, "admin-1");
    expect(queryCustomerIdsByTier).toHaveBeenLastCalledWith(
      prisma,
      expect.objectContaining({ tier: "VIP", search: "vip" }),
    );
    expect(res.totalMatched).toBe(1);
    expect(res.buffer.toString("utf8")).toContain("vip1@example.com");
    expect(res.buffer.toString("utf8")).not.toContain("unpaid@example.com");
  });

  it("the tier rule is the list's rule (shared helpers)", () => {
    expect(
      calculateCustomerTier(
        customerTotalSpent([{ totalAmount: 10000, paymentStatus: PaymentStatus.PAID, status: OrderStatus.PENDING }]),
      ),
    ).toBe("VIP");
    // P4-NEW-6: ONE revenue definition (financial-policy.ts). Delivered but NOT paid (cash not collected yet) is not money spent.
    expect(
      customerTotalSpent([{ totalAmount: 100, paymentStatus: PaymentStatus.PENDING, status: OrderStatus.DELIVERED }]),
    ).toBe(0);
    // a cancelled order settled as paid by hand is held money, not spent
    expect(
      customerTotalSpent([{ totalAmount: 400, paymentStatus: PaymentStatus.PAID, status: OrderStatus.CANCELLED }]),
    ).toBe(0);
    // confirmed refunds (partial) come off what was spent
    expect(
      customerTotalSpent([
        {
          totalAmount: 500,
          paymentStatus: PaymentStatus.PAID,
          status: OrderStatus.DELIVERED,
          refunds: [{ amountCents: 5000 }],
        },
      ]),
    ).toBe(450);
    expect(customerTotalSpent(undefined)).toBe(0);
  });

  it("more matches than the cap: the file holds the first MAX_EXPORT_ROWS and the answer says it was cut", async () => {
    const many = Array.from({ length: MAX_EXPORT_ROWS + 3 }, (_, i) => user(`u${i}`, 10000));
    const { service } = build(many);
    const res = await service.exportCustomers({ format: "csv", tier: "VIP" }, "admin-1");
    expect(res).toMatchObject({ totalMatched: MAX_EXPORT_ROWS + 3, count: MAX_EXPORT_ROWS, truncated: true });
  });

  it("no match: an empty file (header only) and zero counts, not an error", async () => {
    const { service } = build([user("a", 5)]);
    const res = await service.exportCustomers({ format: "csv", tier: "VIP" }, "admin-1");
    expect(res).toMatchObject({ totalMatched: 0, count: 0, truncated: false });
  });

  it("the audit entry records the filters but never the search text", async () => {
    const { service, audit } = build([user("a", 1)]);
    await service.exportCustomers({ format: "csv", search: "secret@person.com", tier: "NEW" }, "admin-1");
    const logged = JSON.stringify(audit.record.mock.calls);
    expect(logged).toContain('"tier":"NEW"');
    expect(logged).toContain('"hasSearch":true');
    expect(logged).not.toContain("secret@person.com");
  });

  it("an unknown date or format is still a 400", async () => {
    const { service } = build([]);
    await expect(service.exportCustomers({ format: "xml" }, "a")).rejects.toThrow(BadRequestException);
    await expect(service.exportCustomers({ format: "csv", startDate: "nope" }, "a")).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe("customers export request contract (R5-01)", () => {
  it("accepts search and tier; refuses an unknown tier, an over-long search and unknown keys", async () => {
    await expect(parse({ format: "csv", search: "mona", tier: "VIP" })).resolves.toMatchObject({
      search: "mona",
      tier: "VIP",
    });
    await expect(parse({ tier: "GOLD" })).rejects.toBeDefined();
    await expect(parse({ search: "x".repeat(201) })).rejects.toBeDefined();
    await expect(parse({ role: "ADMIN" })).rejects.toBeDefined();
    await expect(parse({})).resolves.toBeDefined();
  });

  it("the route still needs customers.export", () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, CustomersExportController.prototype.exportCustomers)).toEqual([
      "customers.export",
    ]);
  });

  it("the controller reports the sizes in headers so the dashboard can say when the file was cut", async () => {
    const exportService = {
      exportCustomers: jest.fn().mockResolvedValue({
        buffer: Buffer.from("x"),
        filename: "c.csv",
        mimeType: "text/csv",
        totalMatched: 7000,
        count: 5000,
        truncated: true,
      }),
    };
    const res = { setHeader: jest.fn().mockReturnThis(), send: jest.fn() };
    await new CustomersExportController(exportService as never).exportCustomers(
      { format: "csv" },
      { user: { id: "a" } } as never,
      res as never,
    );
    expect(res.setHeader).toHaveBeenCalledWith("X-Export-Total-Matched", "7000");
    expect(res.setHeader).toHaveBeenCalledWith("X-Export-Count", "5000");
    expect(res.setHeader).toHaveBeenCalledWith("X-Export-Truncated", "true");
  });
});
