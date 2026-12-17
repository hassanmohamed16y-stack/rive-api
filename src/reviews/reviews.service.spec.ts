import { Test, TestingModule } from "@nestjs/testing";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { ReviewsService } from "./reviews.service";

describe("ReviewsService", () => {
  let service: ReviewsService;

  const mockPrismaService = {
    product: {
      findFirst: jest.fn(),
    },
    review: {
      create: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
  };

  const mockAuditLogService = {
    record: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReviewsService,
        { provide: PrismaService, useValue: mockPrismaService },
        { provide: AuditLogService, useValue: mockAuditLogService },
      ],
    }).compile();

    service = module.get<ReviewsService>(ReviewsService);
    jest.clearAllMocks();
  });

  it("should create a pending review for a valid product", async () => {
    mockPrismaService.product.findFirst.mockResolvedValue({ id: "p1" });
    mockPrismaService.review.create.mockResolvedValue({
      id: "r1",
      productId: "p1",
      rating: 5,
      isApproved: false,
    });

    const res = await service.createReview("p1", { rating: 5, comment: "Loved it" });
    expect(res.isApproved).toBe(false);
  });
});

describe("P2b-S1-005 review public privacy", () => {
  it("P3-4-S1-005a: controller never defaults author name to the customer's e-mail and responses omit customerId", async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ReviewsController } = require("./reviews.controller");
    const rows: any[] = [];
    const prisma: any = {
      product: { findFirst: jest.fn(async () => ({ id: "p1", name: "Robe" })) },
      review: {
        create: jest.fn(async ({ data, select }: any) => {
          const r = { id: "r1", ...data, createdAt: new Date(), updatedAt: new Date() };
          rows.push(r);
          return select ? Object.fromEntries(Object.keys(select).map((k) => [k, (r as any)[k]])) : r;
        }),
        findMany: jest.fn(async (args: any) =>
          rows.map((r) => {
            const full = { ...r, isApproved: true };
            if (!args?.select) return full;
            return Object.fromEntries(Object.keys(args.select).map((k) => [k, (full as any)[k]]));
          }),
        ),
        count: jest.fn(async () => rows.length),
      },
    };
    const controller = new ReviewsController(new ReviewsService(prisma, { record: jest.fn() } as any));
    const req: any = { user: { id: "u1", userId: "u1", email: "aisha.private@example.com" } };

    const created = await controller.createReview("p1", { rating: 5, comment: "great" } as any, req);
    const publicJson = JSON.stringify(await controller.getApprovedReviews("p1", { page: 1, limit: 20 } as any));
    expect(JSON.stringify(created)).not.toContain("aisha.private@example.com");
    expect(JSON.stringify(created)).not.toContain("customerId");
    expect(publicJson).not.toContain("aisha.private@example.com");
    expect(publicJson).not.toContain("customerId");
    expect(rows[0].customerId).toBe("u1"); // still stored internally
  });
});
