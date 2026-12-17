import { BadRequestException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { ReferralsService } from "./referrals.service";

describe("ReferralsService", () => {
  let service: ReferralsService;

  const mockPrismaService = {
    referralCode: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    referralReward: {
      create: jest.fn(),
    },
    $transaction: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [ReferralsService, { provide: PrismaService, useValue: mockPrismaService }],
    }).compile();

    service = module.get<ReferralsService>(ReferralsService);
    jest.clearAllMocks();
  });

  it("should generate a new code if user does not have one", async () => {
    mockPrismaService.referralCode.findFirst.mockResolvedValue(null);
    mockPrismaService.referralCode.create.mockImplementation(({ data }: any) =>
      Promise.resolve({ id: "ref1", ...data }),
    );

    const res = await service.getMyCode("user123");
    expect(res.code).toBeDefined();
    expect(res.customerId).toBe("user123");
  });

  it("should prevent self referral", async () => {
    mockPrismaService.referralCode.findUnique.mockResolvedValue({
      id: "ref1",
      code: "REF-1234",
      customerId: "user123",
      customer: { fullName: "Aisha" },
    });

    await expect(service.validateCode("REF-1234", "user123")).rejects.toThrow(BadRequestException);
  });

  it("P3-4-S1-010: validate shows first name + family initial only, and the dead recordReward writer is gone", async () => {
    mockPrismaService.referralCode.findUnique.mockResolvedValue({
      id: "ref1",
      code: "REF-1234",
      customerId: "owner",
      customer: { fullName: "Aisha Rashed Mansour" },
    });
    const res = await service.validateCode("ref-1234", "someone-else");
    expect(res.referrerName).toBe("Aisha M.");
    expect(JSON.stringify(res)).not.toContain("Rashed");
    expect((service as unknown as { recordReward?: unknown }).recordReward).toBeUndefined();
  });

  // RIV-REV-052
  describe("getMyCode race", () => {
    const p2002 = Object.assign(new Error("unique"), { code: "P2002" });
    it("returns the row created by the concurrent winner instead of failing or creating a second code", async () => {
      mockPrismaService.referralCode.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ id: "w", customerId: "u1", code: "REF-WIN" });
      mockPrismaService.referralCode.create.mockRejectedValueOnce(p2002);
      await expect(service.getMyCode("u1")).resolves.toMatchObject({ code: "REF-WIN" });
      expect(mockPrismaService.referralCode.create).toHaveBeenCalledTimes(1);
    });
    it("retries with a new random code when the code itself collided with another customer's", async () => {
      mockPrismaService.referralCode.findFirst.mockResolvedValue(null);
      mockPrismaService.referralCode.create
        .mockRejectedValueOnce(p2002)
        .mockImplementationOnce(async ({ data }: any) => ({ id: "n", ...data }));
      await expect(service.getMyCode("u1")).resolves.toMatchObject({ customerId: "u1" });
      expect(mockPrismaService.referralCode.create).toHaveBeenCalledTimes(2);
    });
    it("gives up with a clear error after repeated collisions, and never swallows other errors", async () => {
      mockPrismaService.referralCode.findFirst.mockResolvedValue(null);
      mockPrismaService.referralCode.create.mockRejectedValue(p2002);
      await expect(service.getMyCode("u1")).rejects.toThrow("Could not create a referral code");
      mockPrismaService.referralCode.create.mockReset().mockRejectedValue(new Error("db down"));
      await expect(service.getMyCode("u1")).rejects.toThrow("db down");
    });
  });
});
