import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { PUBLIC_PRODUCT_WHERE } from "../products/product-visibility";
import { PrismaService } from "../prisma/prisma.service";

@Injectable()
export class WishlistService {
  constructor(private readonly prisma: PrismaService) {}

  async getWishlist(customerId: string) {
    return this.prisma.wishlistItem.findMany({
      where: { customerId, product: PUBLIC_PRODUCT_WHERE },
      include: {
        product: {
          include: {
            images: { where: { isPrimary: true }, take: 1 },
            category: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async addToWishlist(customerId: string, productId: string) {
    // RIV-REV-051: only products a shopper can see may be added (not deleted, not draft/archived).
    const product = await this.prisma.product.findFirst({
      where: { id: productId, ...PUBLIC_PRODUCT_WHERE },
    });
    if (!product) {
      throw new NotFoundException(`Product ${productId} was not found`);
    }

    try {
      return await this.prisma.wishlistItem.create({
        data: {
          customerId,
          productId,
        },
        include: {
          product: {
            include: {
              images: { where: { isPrimary: true }, take: 1 },
              category: true,
            },
          },
        },
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException("Product is already in wishlist");
      }
      throw error;
    }
  }

  async removeFromWishlist(customerId: string, productId: string) {
    const item = await this.prisma.wishlistItem.findUnique({
      where: {
        customerId_productId: {
          customerId,
          productId,
        },
      },
    });

    if (!item) {
      throw new NotFoundException(`Product ${productId} was not found in user wishlist`);
    }

    await this.prisma.wishlistItem.delete({
      where: { id: item.id },
    });

    return { success: true };
  }
}
