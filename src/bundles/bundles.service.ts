import { Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { PUBLIC_PRODUCT_WHERE } from "../products/product-visibility";
import { PrismaService } from "../prisma/prisma.service";
import { CreateBundleDto } from "./dto/create-bundle.dto";
import { UpdateBundleDto } from "./dto/update-bundle.dto";

@Injectable()
export class BundlesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async create(dto: CreateBundleDto, actorUserId?: string) {
    const bundle = await this.prisma.bundle.create({
      data: {
        name: dto.name,
        productIds: dto.productIds as unknown as Prisma.InputJsonValue,
        bundlePrice: dto.bundlePrice,
        isActive: dto.isActive ?? true,
      },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "bundle.create",
      entityType: "Bundle",
      entityId: bundle.id,
      changes: dto,
    });

    return bundle;
  }

  /** Ids (of the given ones) a shopper may see. */
  private async publicProductIds(ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.product.findMany({
      where: { id: { in: ids }, ...PUBLIC_PRODUCT_WHERE },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  private bundleProductIds(bundle: { productIds: Prisma.JsonValue }): string[] {
    return Array.isArray(bundle.productIds) ? bundle.productIds.filter((x): x is string => typeof x === "string") : [];
  }

  /** RIV-REV-050: a bundle is shown only while it is active AND every product in it is visible to shoppers. */
  async findAllPublic(pagination?: PaginationInput) {
    const { page, limit, skip } = resolvePagination(pagination);
    const active = await this.prisma.bundle.findMany({ where: { isActive: true }, orderBy: { createdAt: "desc" } });
    const visible = await this.publicProductIds([...new Set(active.flatMap((b) => this.bundleProductIds(b)))]);
    const shown = active.filter((b) => {
      const ids = this.bundleProductIds(b);
      return ids.length > 0 && ids.every((id) => visible.has(id));
    });
    return { data: shown.slice(skip, skip + limit), meta: buildPaginationMeta(page, limit, shown.length) };
  }

  async findOnePublic(id: string) {
    const bundle = await this.prisma.bundle.findFirst({ where: { id, isActive: true } });
    const ids = bundle ? this.bundleProductIds(bundle) : [];
    const visible = await this.publicProductIds(ids);
    if (!bundle || ids.length === 0 || !ids.every((p) => visible.has(p))) {
      throw new NotFoundException(`Bundle ${id} was not found`);
    }
    return bundle;
  }

  async findAllAdmin(pagination?: PaginationInput) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const [data, total] = await Promise.all([
      this.prisma.bundle.findMany({
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.bundle.count(),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async findOne(id: string) {
    const bundle = await this.prisma.bundle.findUnique({ where: { id } });
    if (!bundle) {
      throw new NotFoundException(`Bundle ${id} was not found`);
    }
    return bundle;
  }

  async update(id: string, dto: UpdateBundleDto, actorUserId?: string) {
    await this.findOne(id);

    const updated = await this.prisma.bundle.update({
      where: { id },
      data: {
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.productIds ? { productIds: dto.productIds as unknown as Prisma.InputJsonValue } : {}),
        ...(dto.bundlePrice !== undefined ? { bundlePrice: dto.bundlePrice } : {}),
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "bundle.update",
      entityType: "Bundle",
      entityId: updated.id,
      changes: dto,
    });

    return updated;
  }

  async remove(id: string, actorUserId?: string) {
    await this.findOne(id);
    await this.prisma.bundle.delete({ where: { id } });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "bundle.delete",
      entityType: "Bundle",
      entityId: id,
      changes: { deleted: true },
    });

    return { success: true };
  }
}
