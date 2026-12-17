import * as crypto from "crypto";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { PrismaService } from "../prisma/prisma.service";

/** First name + initial of the family name ("Aisha R."): the code owner's full name is never disclosed (P2b-S1-010). */
export function publicFirstName(fullName?: string | null): string {
  const parts = (fullName ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "Friend";
  const first = parts[0];
  return parts.length > 1 ? `${first} ${Array.from(parts[parts.length - 1])[0]}.` : first;
}

@Injectable()
export class ReferralsService {
  constructor(private readonly prisma: PrismaService) {}

  private generateCode(userId: string): string {
    const randomHex = crypto.randomBytes(3).toString("hex").toUpperCase();
    const shortUser = userId.slice(-4).toUpperCase();
    return `REF-${shortUser}${randomHex}`;
  }

  /**
   * RIV-REV-052: exactly one code per customer, even when two requests arrive together. The database enforces it
   * (unique customerId); a loser of the race re-reads the winner's row, and a collision on the random code itself
   * just draws a new one.
   */
  async getMyCode(userId: string) {
    const existing = await this.prisma.referralCode.findFirst({ where: { customerId: userId } });
    if (existing) return existing;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.prisma.referralCode.create({
          data: { customerId: userId, code: this.generateCode(userId) },
        });
      } catch (error) {
        if (!isPrismaErrorCode(error, "P2002")) throw error;
        const winner = await this.prisma.referralCode.findFirst({ where: { customerId: userId } });
        if (winner) return winner; // another request created this customer's code first
        // otherwise the random code collided with someone else's: try another one
      }
    }
    throw new ConflictException("Could not create a referral code, please try again");
  }

  async validateCode(code: string, currentUserId?: string) {
    const normalizedCode = code.trim().toUpperCase();
    const ref = await this.prisma.referralCode.findUnique({
      where: { code: normalizedCode },
      include: { customer: true },
    });

    if (!ref) {
      throw new NotFoundException(`Referral code "${normalizedCode}" is invalid`);
    }

    if (currentUserId && ref.customerId === currentUserId) {
      throw new BadRequestException("You cannot use your own referral code");
    }

    return {
      valid: true,
      discountPercent: 10,
      fixedDiscountAmount: 50,
      code: ref.code,
      referrerName: publicFirstName(ref.customer?.fullName),
    };
  }
}
