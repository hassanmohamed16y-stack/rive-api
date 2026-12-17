import { ProductSortField, SortOrder, buildProductOrderBy } from "./product-sort";
import { PUBLIC_PRODUCT_WHERE } from "./product-visibility";
import { ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma, ProductStatus, Size } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { escapeLike, foldArabic } from "../common/utils/arabic-search";
import { DEFAULT_VARIANT_COLOR_HEX } from "./product-variant.constants";
import { CreateProductDto } from "./dto/create-product.dto";
import { CreateProductImageDto } from "./dto/create-product-image.dto";
import { CreateProductVariantDto } from "./dto/create-product-variant.dto";
import { SetProductCostDto } from "./dto/set-product-cost.dto";
import { UpdateProductImageDto } from "./dto/update-product-image.dto";
import { UpdateProductVariantDto } from "./dto/update-product-variant.dto";

const productInclude = {
  category: true,
  images: {
    orderBy: { createdAt: "asc" as const },
  },
  variants: {
    orderBy: { createdAt: "asc" as const },
  },
} satisfies Prisma.ProductInclude;

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async findAll(
    filters?: {
      category?: string;
      collection?: string;
      maxPrice?: string;
      minPrice?: string;
      hasDiscount?: string;
      inStockOnly?: string;
      isFeatured?: string;
      search?: string;
      status?: ProductStatus;
      sortBy?: ProductSortField;
      sortOrder?: SortOrder;
    },
    pagination?: PaginationInput,
    includeAllStatuses = false,
  ) {
    // Public callers always get the shared public rule; a `status` filter is honoured for the admin list only
    // (RIV-REV-050: a public request must never be able to ask for drafts).
    const where: Prisma.ProductWhereInput = includeAllStatuses
      ? { deletedAt: null, ...(filters?.status ? { status: filters.status } : {}) }
      : { ...PUBLIC_PRODUCT_WHERE };

    if (filters?.category) {
      where.category = {
        slug: filters.category,
      };
    }

    if (filters?.collection) {
      where.collections = {
        some: {
          collection: {
            OR: [{ slug: filters.collection }, { id: filters.collection }],
          },
        },
      };
    }

    if (filters?.maxPrice !== undefined) {
      const max = parseFloat(filters.maxPrice);
      if (!isNaN(max)) {
        where.price = { ...(typeof where.price === "object" ? where.price : {}), lte: max };
      }
    }

    if (filters?.minPrice !== undefined) {
      const min = parseFloat(filters.minPrice);
      if (!isNaN(min)) {
        where.price = { ...(typeof where.price === "object" ? where.price : {}), gte: min };
      }
    }

    if (filters?.hasDiscount === "true") {
      // A real discount is compareAtPrice > price (a compare price that is equal or lower is not a discount). PostgreSQL keeps that
      // answer in the generated column "hasDiscount" (migration 20261220000000), so the filter is part of the one list query: it applies
      // BEFORE pagination and the total comes from the same condition (A7: no separate id query any more).
      where.hasDiscount = true;
    }

    if (filters?.inStockOnly === "true") {
      where.variants = { some: { isAvailable: true, stock: { gt: 0 } } };
    }

    if (filters?.isFeatured !== undefined) {
      where.isFeatured = filters.isFeatured === "true";
    }

    if (filters?.search) {
      const searchTerm = filters.search.trim();
      // T9: Arabic-aware matching. "Product"."searchText" is the folded name + description + shortDescription kept by PostgreSQL
      // (migration 20261218000000_product_search_text, same rules as foldArabic: diacritics, tatweel, alef/yaa/taa-marbuta variants,
      // Arabic digits), so spelling variants find each other and a trigram index serves the LIKE. Latin text is matched
      // case-insensitively as before. The matching ids are selected first and the usual filters, sort and paging apply to them.
      // chr(31) separates the three fields in the stored text, so a typed control character is dropped, never matched.
      // eslint-disable-next-line no-control-regex
      const folded = escapeLike(foldArabic(searchTerm).replace(/[\u0000-\u001f]/g, ""));
      if (folded) {
        const pattern = `%${folded}%`;
        const matches = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT "id" FROM "Product"
          WHERE "deletedAt" IS NULL AND "searchText" LIKE ${pattern}
          LIMIT 5000`);
        const ids = matches.map((m) => m.id);
        const existing = (where.id as { in?: string[] } | undefined)?.in;
        where.id = { in: existing ? ids.filter((id) => existing.includes(id)) : ids };
      }
    }

    const { page, limit, skip, take } = resolvePagination(pagination);
    const [data, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        include: {
          category: true,
          // Cards need the main photo and the hover photo: the primary one first, otherwise the oldest.
          // (Filtering on isPrimary returned NO photo for a product whose images were never flagged primary
          // - e.g. created without isPrimary, or its primary image was deleted - and never had a second photo.)
          images: {
            orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }, { id: "asc" }],
            take: 2,
          },
          variants: {
            orderBy: { createdAt: "asc" },
          },
        },
        // The sort is applied by the database; the requested field is mapped through an allowlist and
        // the unique id is the last tie-breaker, so pagination is deterministic (product-sort.ts).
        orderBy: buildProductOrderBy(filters?.sortBy, filters?.sortOrder),
        skip,
        take,
      }),
      this.prisma.product.count({ where }),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async findOneBySlug(slug: string, includeAllStatuses = false) {
    const product = await this.prisma.product.findFirst({
      where: includeAllStatuses ? { slug, deletedAt: null } : { slug, ...PUBLIC_PRODUCT_WHERE },
      include: productInclude,
    });

    if (!product) {
      throw new NotFoundException(`Product "${slug}" was not found`);
    }

    return product;
  }

  async findByIdForAdmin(id: string) {
    const product = await this.prisma.product.findUnique({
      where: { id },
      include: productInclude,
    });

    if (!product) {
      throw new NotFoundException(`Product ${id} was not found`);
    }

    return product;
  }

  async create(dto: CreateProductDto, actorUserId?: string) {
    const categorySlug = dto.categorySlug || "uncategorized";
    let category = await this.prisma.category.findUnique({
      where: { slug: categorySlug },
    });

    if (!category) {
      if (!dto.categorySlug || dto.categorySlug === "uncategorized") {
        category = await this.prisma.category.create({
          data: {
            name: "Uncategorized",
            slug: "uncategorized",
            description: "Default fallback category",
          },
        });
      } else {
        throw new NotFoundException(`Category "${dto.categorySlug}" was not found`);
      }
    }

    const variantsData =
      dto.variants && dto.variants.length > 0
        ? dto.variants.map((variant) => ({
            sku: variant.sku,
            colorHex: variant.colorHex ?? DEFAULT_VARIANT_COLOR_HEX,
            size: variant.size,
            price: variant.price,
            stock: variant.stock ?? 0,
            isAvailable: variant.isAvailable ?? true,
          }))
        : [
            {
              sku: `${dto.slug.toUpperCase()}-DEFAULT`,
              colorHex: DEFAULT_VARIANT_COLOR_HEX,
              size: Size.FREE_SIZE,
              price: dto.price,
              stock: 0,
              isAvailable: true,
            },
          ];

    const imagesData =
      dto.images && dto.images.length > 0
        ? dto.images.map((image) => ({
            url: image.url,
            altText: image.altText,
            isPrimary: image.isPrimary ?? false,
          }))
        : [];

    let product;
    try {
      product = await this.prisma.product.create({
        data: {
          name: dto.name,
          slug: dto.slug,
          description: dto.description,
          shortDescription: dto.shortDescription,
          seoTitle: dto.seoTitle,
          seoDescription: dto.seoDescription,
          price: dto.price,
          compareAtPrice: dto.compareAtPrice,
          isFeatured: dto.isFeatured ?? false,
          status: dto.status ?? "ACTIVE",
          displayOrder: dto.displayOrder ?? 0,
          category: {
            connect: { id: category.id },
          },
          ...(actorUserId
            ? {
                createdBy: { connect: { id: actorUserId } },
                updatedBy: { connect: { id: actorUserId } },
              }
            : {}),
          ...(imagesData.length > 0
            ? {
                images: {
                  create: imagesData,
                },
              }
            : {}),
          variants: {
            create: variantsData,
          },
        },
        include: productInclude,
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException("A product with this slug or a variant with this SKU already exists");
      }
      throw error;
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.create",
      entityType: "Product",
      entityId: product.id,
      changes: dto,
    });

    return product;
  }

  /**
   * A6: when a product's slug changes, the old one is remembered so the old link can answer 301 to the new address.
   * A slug that is live again (used by a product now) is removed from the history: the live slug always wins.
   */
  private async rememberOldSlug(productId: string, oldSlug: string | undefined, newSlug: string) {
    if (!oldSlug || oldSlug === newSlug) return;
    try {
      await this.prisma.$transaction([
        this.prisma.productSlugHistory.deleteMany({ where: { slug: newSlug } }),
        this.prisma.productSlugHistory.upsert({
          where: { slug: oldSlug },
          create: { productId, slug: oldSlug },
          update: { productId },
        }),
      ]);
    } catch (error) {
      // The product was saved; only the redirect is missing. Never fail the owner's edit for it, but never be silent either.
      this.logger.warn(
        `Could not remember the old slug of product ${productId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** A6: the current public slug of the product an old slug belonged to; 404 when there is none (or the product is not public). */
  async findRedirectSlug(oldSlug: string): Promise<{ slug: string }> {
    const product = await this.prisma.product.findFirst({
      where: { slugHistory: { some: { slug: oldSlug } }, ...PUBLIC_PRODUCT_WHERE },
      select: { slug: true },
    });
    if (!product) throw new NotFoundException(`Product "${oldSlug}" was not found`);
    return { slug: product.slug };
  }

  async update(id: string, data: Prisma.ProductUpdateInput, actorUserId?: string) {
    const currentProduct = await this.prisma.product.findUnique({
      where: { id },
      select: { price: true, slug: true },
    });

    let product;
    try {
      product = await this.prisma.product.update({
        where: { id },
        data: {
          ...data,
          ...(actorUserId ? { updatedBy: { connect: { id: actorUserId } } } : {}),
        },
        include: productInclude,
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        throw new NotFoundException(`Product ${id} was not found`);
      }
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException("A product with this slug already exists");
      }
      throw error;
    }

    await this.rememberOldSlug(id, currentProduct?.slug, product.slug);

    if (currentProduct && data.price !== undefined && Number(currentProduct.price) !== Number(data.price)) {
      await this.prisma.priceHistory.create({
        data: {
          productId: id,
          oldPrice: currentProduct.price,
          newPrice: data.price as any,
          changedById: actorUserId,
        },
      });
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.update",
      entityType: "Product",
      entityId: product.id,
      changes: data,
    });

    return product;
  }

  async reorder(productIds: string[], actorUserId?: string) {
    await this.prisma.$transaction(
      productIds.map((id, index) =>
        this.prisma.product.update({
          where: { id },
          data: { displayOrder: index },
        }),
      ),
    );

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.reorder",
      entityType: "Product",
      entityId: "bulk",
      changes: { productIds },
    });

    return { success: true };
  }

  async delete(id: string, actorUserId?: string) {
    let product;
    try {
      // First ensure the product exists and fetch it
      product = await this.prisma.product.findUnique({
        where: { id },
        include: productInclude,
      });
      if (!product) {
        throw new NotFoundException(`Product ${id} was not found`);
      }

      // Execute soft delete directly via Prisma update setting deletedAt = new Date()
      // while keeping status intact.
      // Free the unique slug and SKUs: a soft-deleted row would otherwise block creating a new
      // product with the same slug/SKU ("already exists" for something nobody can see).
      const suffix = `~deleted~${Date.now()}`;
      product = await this.prisma.product.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          ...(product.slug ? { slug: `${product.slug}${suffix}` } : {}),
          ...(product.variants?.length
            ? {
                variants: {
                  update: product.variants.map((variant) => ({
                    where: { id: variant.id },
                    data: { sku: `${variant.sku}${suffix}` },
                  })),
                },
              }
            : {}),
          ...(actorUserId ? { updatedBy: { connect: { id: actorUserId } } } : {}),
        },
        include: productInclude,
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        throw new NotFoundException(`Product ${id} was not found`);
      }
      throw error;
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.delete",
      entityType: "Product",
      entityId: product.id,
      changes: { deleted: true },
    });

    return product;
  }

  private async assertProductExists(productId: string) {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      select: { id: true },
    });
    if (!product) {
      throw new NotFoundException(`Product ${productId} was not found`);
    }
  }

  async addVariant(productId: string, dto: CreateProductVariantDto, actorUserId?: string) {
    await this.assertProductExists(productId);

    try {
      const variant = await this.prisma.productVariant.create({
        data: {
          productId,
          sku: dto.sku,
          colorHex: dto.colorHex ?? DEFAULT_VARIANT_COLOR_HEX,
          size: dto.size,
          price: dto.price,
          stock: dto.stock ?? 0,
          isAvailable: dto.isAvailable ?? true,
        },
      });

      await this.auditLogService.record({
        userId: actorUserId,
        action: "product.variant.create",
        entityType: "ProductVariant",
        entityId: variant.id,
        changes: dto,
      });

      return variant;
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException(`A variant with SKU "${dto.sku}" already exists`);
      }
      throw error;
    }
  }

  async updateVariant(productId: string, variantId: string, dto: UpdateProductVariantDto, actorUserId?: string) {
    const existing = await this.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
    });

    if (!existing) {
      throw new NotFoundException(`Variant ${variantId} was not found for product ${productId}`);
    }

    const { expectedUpdatedAt, ...data } = dto;

    let updateCount: number;
    try {
      // Optimistic locking (TOCTOU guard): the update only applies if the row's updatedAt
      // still matches what the client last read. A concurrent admin update in between would
      // have changed updatedAt, causing this conditional update to affect zero rows.
      const result = await this.prisma.productVariant.updateMany({
        where: {
          id: variantId,
          productId,
          updatedAt: new Date(expectedUpdatedAt),
        },
        data,
      });
      updateCount = result.count;
    } catch (error) {
      if (isPrismaErrorCode(error, "P2002")) {
        throw new ConflictException(`A variant with SKU "${data.sku}" already exists`);
      }
      throw error;
    }

    if (updateCount !== 1) {
      throw new ConflictException(
        "This variant was modified by another user in the meantime. Reload the data and try again.",
      );
    }

    const variant = await this.prisma.productVariant.findUniqueOrThrow({
      where: { id: variantId },
    });

    if (data.price !== undefined && Number(existing.price) !== Number(data.price)) {
      await this.prisma.priceHistory.create({
        data: {
          productId,
          productVariantId: variantId,
          oldPrice: existing.price,
          newPrice: data.price as any,
          changedById: actorUserId,
        },
      });
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.variant.update",
      entityType: "ProductVariant",
      entityId: variant.id,
      changes: data,
    });

    return variant;
  }

  async removeVariant(productId: string, variantId: string, actorUserId?: string) {
    const existing = await this.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
    });

    if (!existing) {
      throw new NotFoundException(`Variant ${variantId} was not found for product ${productId}`);
    }

    try {
      await this.prisma.productVariant.delete({ where: { id: variantId } });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2003")) {
        throw new ConflictException("Cannot delete a variant that has existing order items");
      }
      throw error;
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.variant.delete",
      entityType: "ProductVariant",
      entityId: variantId,
      changes: { deleted: true },
    });

    return { success: true };
  }

  async addImage(productId: string, dto: CreateProductImageDto, actorUserId?: string) {
    await this.assertProductExists(productId);

    const image = await this.prisma.productImage.create({
      data: {
        productId,
        url: dto.url,
        altText: dto.altText,
        isPrimary: dto.isPrimary ?? false,
      },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.image.create",
      entityType: "ProductImage",
      entityId: image.id,
      changes: dto,
    });

    return image;
  }

  async updateImage(productId: string, imageId: string, dto: UpdateProductImageDto, actorUserId?: string) {
    const existing = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });

    if (!existing) {
      throw new NotFoundException(`Image ${imageId} was not found for product ${productId}`);
    }

    if (dto.isPrimary === true) {
      await this.prisma.productImage.updateMany({
        where: { productId, isPrimary: true },
        data: { isPrimary: false },
      });
    }

    const updatedImage = await this.prisma.productImage.update({
      where: { id: imageId },
      data: {
        ...(dto.altText !== undefined ? { altText: dto.altText } : {}),
        ...(dto.isPrimary !== undefined ? { isPrimary: dto.isPrimary } : {}),
      },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.image.update",
      entityType: "ProductImage",
      entityId: imageId,
      changes: dto,
    });

    return updatedImage;
  }

  /** Purchase cost lives in its own table so public product queries can never expose it. */
  async getCost(productId: string) {
    await this.assertProductExists(productId);
    const row = await this.prisma.productCost.findUnique({
      where: { productId },
    });
    return {
      productId,
      costPrice: row ? Number(row.costPrice) : null,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  async setCost(productId: string, dto: SetProductCostDto, actorUserId?: string) {
    await this.assertProductExists(productId);
    const row = await this.prisma.productCost.upsert({
      where: { productId },
      create: { productId, costPrice: dto.costPrice },
      update: { costPrice: dto.costPrice },
    });
    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.cost.set",
      entityType: "Product",
      entityId: productId,
      changes: { costPrice: dto.costPrice },
    });
    return {
      productId,
      costPrice: Number(row.costPrice),
      updatedAt: row.updatedAt,
    };
  }

  async getPriceHistory(productId: string) {
    await this.assertProductExists(productId);

    return this.prisma.priceHistory.findMany({
      where: {
        OR: [{ productId }, { productVariant: { productId } }],
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async removeImage(productId: string, imageId: string, actorUserId?: string) {
    const existing = await this.prisma.productImage.findFirst({
      where: { id: imageId, productId },
    });

    if (!existing) {
      throw new NotFoundException(`Image ${imageId} was not found for product ${productId}`);
    }

    try {
      await this.prisma.productImage.delete({ where: { id: imageId } });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        throw new NotFoundException(`Image ${imageId} was not found for product ${productId}`);
      }
      throw error;
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "product.image.delete",
      entityType: "ProductImage",
      entityId: imageId,
      changes: { deleted: true },
    });

    return { success: true };
  }

  /**
   * Quick stock lookup for the admin app: by exact SKU (barcode) first, then SKU / product name
   * containing the text. Returns sizes/colors with their current stock.
   */
  async lookupVariants(query: string, limit = 30) {
    const q = query.trim();
    if (!q) return [];
    const take = Math.max(1, Math.min(limit, 50));
    const select = {
      id: true,
      sku: true,
      size: true,
      colorHex: true,
      stock: true,
      price: true,
      isAvailable: true,
      updatedAt: true,
      productId: true,
      product: { select: { name: true, status: true } },
    } as const;
    const exact = await this.prisma.productVariant.findMany({
      where: { sku: { equals: q, mode: "insensitive" } },
      select,
      take,
    });
    const more =
      exact.length >= take
        ? []
        : await this.prisma.productVariant.findMany({
            where: {
              id: { notIn: exact.map((v) => v.id) },
              OR: [
                { sku: { contains: q, mode: "insensitive" } },
                { product: { name: { contains: q, mode: "insensitive" } } },
              ],
            },
            select,
            orderBy: [{ productId: "asc" }, { createdAt: "asc" }],
            take: take - exact.length,
          });
    return [...exact, ...more].map((v) => ({
      variantId: v.id,
      productId: v.productId,
      productName: v.product?.name ?? "",
      productStatus: v.product?.status ?? null,
      sku: v.sku,
      size: v.size,
      colorHex: v.colorHex,
      stock: v.stock,
      price: v.price,
      isAvailable: v.isAvailable,
      updatedAt: v.updatedAt,
    }));
  }
}
