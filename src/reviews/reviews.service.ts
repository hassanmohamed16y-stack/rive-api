import { Injectable, NotFoundException, Optional } from "@nestjs/common";
import { PUBLIC_PRODUCT_WHERE } from "../products/product-visibility";
import { AuditLogService } from "../audit-log/audit-log.service";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { sanitizeUserText } from "../common/utils/text-input";
import { PrismaService } from "../prisma/prisma.service";
import { PushService } from "../push/push.service";
import { ApproveReviewDto } from "./dto/approve-review.dto";
import { CreateReviewDto, REVIEW_AUTHOR_MAX, REVIEW_COMMENT_MAX } from "./dto/create-review.dto";

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
    @Optional() private readonly push?: PushService,
  ) {}

  /** Public fields only: never the customer id nor e-mail (P2b-S1-005). */
  private static readonly PUBLIC_REVIEW_SELECT = {
    id: true,
    productId: true,
    authorName: true,
    rating: true,
    comment: true,
    isApproved: true,
    createdAt: true,
  } as const;

  async createReview(productId: string, dto: CreateReviewDto, customerId?: string, authorName?: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, ...PUBLIC_PRODUCT_WHERE },
    });
    if (!product) {
      throw new NotFoundException(`Product ${productId} was not found`);
    }

    // Plain text only, bounded: the display layers escape too, this is the second line of defence.
    const cleanName = sanitizeUserText(authorName || dto.authorName, { maxLength: REVIEW_AUTHOR_MAX });
    const cleanComment = sanitizeUserText(dto.comment, { maxLength: REVIEW_COMMENT_MAX, multiline: true });
    const review = await this.prisma.review.create({
      data: {
        productId,
        customerId: customerId || null,
        authorName: cleanName || "Guest Customer",
        rating: dto.rating,
        comment: cleanComment || null,
        isApproved: false,
      },
      select: ReviewsService.PUBLIC_REVIEW_SELECT,
    });

    // Tell the team a review waits for approval (low ratings louder). Never blocks the customer.
    if (this.push && review?.id) {
      const low = Number(dto.rating) <= 2;
      const draft = this.push.draft(
        low ? "review.low" : "review.created",
        `${low ? "⚠️ تقييم منخفض" : "⭐ تقييم جديد"} ${"★".repeat(Math.max(0, Math.min(5, Number(dto.rating) || 0)))}`,
        [product.name, cleanComment ? cleanComment.slice(0, 200) : ""].filter(Boolean).join("\n"),
        "/dashboard/reviews",
      );
      void this.push
        .notify(`review:${review.id}`, draft)
        .then(() => this.push?.kick())
        .catch(() => undefined);
    }
    return review;
  }

  async getApprovedReviewsForProduct(productId: string, pagination?: PaginationInput) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const where = { productId, isApproved: true, product: PUBLIC_PRODUCT_WHERE };

    const [data, total] = await Promise.all([
      this.prisma.review.findMany({
        where,
        select: ReviewsService.PUBLIC_REVIEW_SELECT,
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.review.count({ where }),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async findAllAdmin(isApproved?: boolean, pagination?: PaginationInput) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const where = isApproved !== undefined ? { isApproved } : {};

    const [data, total] = await Promise.all([
      this.prisma.review.findMany({
        where,
        include: {
          product: { select: { id: true, name: true, slug: true } },
          customer: { select: { id: true, fullName: true, email: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.review.count({ where }),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async setApproval(id: string, dto: ApproveReviewDto, actorUserId?: string) {
    const review = await this.prisma.review.findUnique({ where: { id } });
    if (!review) {
      throw new NotFoundException(`Review ${id} was not found`);
    }

    const updated = await this.prisma.review.update({
      where: { id },
      data: { isApproved: dto.isApproved },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "review.approval",
      entityType: "Review",
      entityId: id,
      changes: dto,
    });

    return updated;
  }

  async removeReview(id: string, actorUserId?: string) {
    const review = await this.prisma.review.findUnique({ where: { id } });
    if (!review) {
      throw new NotFoundException(`Review ${id} was not found`);
    }

    await this.prisma.review.delete({ where: { id } });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "review.delete",
      entityType: "Review",
      entityId: id,
      changes: { deleted: true },
    });

    return { success: true };
  }
}
