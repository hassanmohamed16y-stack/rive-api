import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { AnalyticsService } from "./analytics.service";

describe("AnalyticsService", () => {
  let service: AnalyticsService;

  const mockPrismaService = {
    // P5: netRevenue() is two SQL statements (gross, then confirmed refunds); the arithmetic is tested on a real database
    $queryRaw: jest.fn(),
    order: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { totalAmount: 15000 }, _count: { _all: 10 } }),
      count: jest.fn().mockResolvedValue(10),
      findMany: jest.fn().mockResolvedValue([]),
    },
    orderItem: {
      groupBy: jest.fn().mockResolvedValue([]),
    },
    // P4-NEW-2: revenue subtracts the confirmed refunds of the orders that count
    refund: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amountCents: 100000 } }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    cartSession: {
      count: jest.fn().mockResolvedValue(20),
    },
    productVariant: {
      findMany: jest.fn().mockResolvedValue([]),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [AnalyticsService, { provide: PrismaService, useValue: mockPrismaService }],
    }).compile();

    service = module.get<AnalyticsService>(AnalyticsService);
    jest.clearAllMocks();
  });

  it("should calculate 30-day analytics overview", async () => {
    mockPrismaService.$queryRaw
      .mockResolvedValueOnce([{ orders: 10, gross: 1500000n }])
      .mockResolvedValueOnce([{ cents: 100000n }]);
    const res = await service.getOverview();
    expect(res.totalSales30Days).toBe(14000); // 15000 paid, minus 1000 confirmed refunds
    expect(res.totalPaidOrders30Days).toBe(10);
    expect(res.conversionRatePercent).toBeDefined();
  });
});
