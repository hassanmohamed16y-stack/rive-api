import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { DeletionRequestStatus, OrderStatus, PaymentStatus, Prisma, UserRole } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { EmailService } from "../email/email.service";
import { buildPaginationMeta, PaginationInput, resolvePagination } from "../common/utils/pagination";
import { PrismaService } from "../prisma/prisma.service";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { anonymizeCustomer, assertCustomerMayBeErased } from "./customer-deletion-policy";
import { CustomerTier, calculateCustomerTier, customerTotalSpent } from "./customers.constants";
import { queryCustomerIdsByTier } from "./customer-tier-query";
import { CreateDeletionRequestDto } from "./dto/create-deletion-request.dto";
import { GetCustomersQueryDto } from "./dto/get-customers-query.dto";
import { ListDeletionRequestsQueryDto } from "./dto/list-deletion-requests-query.dto";
import { RejectDeletionRequestDto } from "./dto/reject-deletion-request.dto";
import { SendCustomerEmailDto } from "./dto/send-customer-email.dto";
import { escapeHtml } from "../common/utils/html";

const customerOrderInclude = {
  items: {
    include: {
      productVariant: {
        include: {
          product: true,
        },
      },
    },
  },
} satisfies Prisma.OrderInclude;

/** Keyset cursor of the activity timeline: the (date, id) of the last item returned. */
export function encodeActivityCursor(date: Date, id: string): string {
  return Buffer.from(JSON.stringify({ d: date.toISOString(), i: id }), "utf8").toString("base64url");
}
export function decodeActivityCursor(raw: string): { d: string; i: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { d?: unknown; i?: unknown };
    if (
      typeof parsed.d !== "string" ||
      typeof parsed.i !== "string" ||
      Number.isNaN(new Date(parsed.d).getTime()) ||
      parsed.i.length < 5 ||
      parsed.i.length > 120
    ) {
      throw new Error("shape");
    }
    return { d: parsed.d, i: parsed.i };
  } catch {
    throw new BadRequestException("cursor is not valid");
  }
}

@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
    private readonly emailService: EmailService,
  ) {}

  private mapCustomerMetrics(user: {
    id: string;
    fullName: string;
    email: string;
    isBlocked?: boolean;
    createdAt: Date;
    orders?: Array<{
      totalAmount: Prisma.Decimal | number;
      paymentStatus: PaymentStatus;
      status: OrderStatus;
      shippingPhone?: string | null;
      refunds?: Array<{ amountCents: number }>;
    }>;
  }) {
    const orders = user.orders ?? [];
    const ordersCount = orders.length;

    const totalSpent = customerTotalSpent(orders);
    const tier = calculateCustomerTier(totalSpent);
    const phone = orders.find((o) => o.shippingPhone)?.shippingPhone ?? null;

    return {
      id: user.id,
      name: user.fullName,
      email: user.email,
      isBlocked: user.isBlocked ?? false,
      phone,
      createdAt: user.createdAt,
      ordersCount,
      totalSpent,
      tier,
    };
  }

  async findAll(query: GetCustomersQueryDto) {
    const { search, tier } = query;
    const { page, limit, skip, take } = resolvePagination(query);

    const where: Prisma.UserWhereInput = {
      role: UserRole.CUSTOMER,
      ...(search
        ? {
            OR: [
              { fullName: { contains: search.trim(), mode: "insensitive" } },
              { email: { contains: search.trim(), mode: "insensitive" } },
            ],
          }
        : {}),
    };

    if (tier) {
      // RIV-REV-003: the tier is decided by the database (spent per customer), then only this page's customers are loaded.
      const targetTier = tier.trim().toUpperCase() as CustomerTier;
      const { ids, total } = await queryCustomerIdsByTier(this.prisma, { tier: targetTier, search, skip, take });
      const users = ids.length
        ? await this.prisma.user.findMany({
            where: { id: { in: ids } },
            include: {
              orders: {
                select: {
                  totalAmount: true,
                  refunds: { where: { status: "CONFIRMED" }, select: { amountCents: true } },
                  paymentStatus: true,
                  status: true,
                  shippingPhone: true,
                  createdAt: true,
                },
                orderBy: { createdAt: "desc" },
              },
            },
          })
        : [];
      const byId = new Map(users.map((u) => [u.id, u]));
      const data = ids.flatMap((id) => (byId.has(id) ? [this.mapCustomerMetrics(byId.get(id)!)] : []));
      return { data, meta: buildPaginationMeta(page, limit, total) };
    }

    const [customers, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        include: {
          orders: {
            select: {
              totalAmount: true,
              refunds: { where: { status: "CONFIRMED" }, select: { amountCents: true } },
              paymentStatus: true,
              status: true,
              shippingPhone: true,
              createdAt: true,
            },
            orderBy: { createdAt: "desc" },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.user.count({ where }),
    ]);

    const data = customers.map((user) => this.mapCustomerMetrics(user));

    return {
      data,
      meta: buildPaginationMeta(page, limit, total),
    };
  }

  async findOne(id: string) {
    const user = await this.prisma.user.findFirst({
      where: {
        id,
        role: UserRole.CUSTOMER,
      },
      include: {
        orders: {
          select: {
            totalAmount: true,
            refunds: { where: { status: "CONFIRMED" }, select: { amountCents: true } },
            paymentStatus: true,
            status: true,
            shippingPhone: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    return this.mapCustomerMetrics(user);
  }

  async findByEmail(email: string) {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.prisma.user.findFirst({
      where: {
        email: normalizedEmail,
        role: UserRole.CUSTOMER,
      },
      include: {
        orders: {
          select: {
            totalAmount: true,
            refunds: { where: { status: "CONFIRMED" }, select: { amountCents: true } },
            paymentStatus: true,
            status: true,
            shippingPhone: true,
            createdAt: true,
          },
          orderBy: { createdAt: "desc" },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`Customer with email ${normalizedEmail} not found`);
    }

    return this.mapCustomerMetrics(user);
  }

  async findCustomerOrders(customerId: string, paginationInput: PaginationInput) {
    const customer = await this.prisma.user.findFirst({
      where: {
        id: customerId,
        role: UserRole.CUSTOMER,
      },
    });

    if (!customer) {
      throw new NotFoundException(`Customer with ID ${customerId} not found`);
    }

    const { page, limit, skip, take } = resolvePagination(paginationInput);
    const where: Prisma.OrderWhereInput = { userId: customerId };

    const [orders, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: customerOrderInclude,
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.order.count({ where }),
    ]);

    return {
      data: orders,
      meta: buildPaginationMeta(page, limit, total),
    };
  }

  /**
   * RIV-REV-018: the timeline is merged from five sources (registration, orders, refunds, status changes, reviews) and read
   * newest-first with a KEYSET cursor over (date, id). Each source is asked only for the rows older than the cursor, limit + 1
   * at a time, so the cost of a page does not grow with the customer's history (it used to load every order and review).
   * The item id carries a source prefix, so (date desc, id desc) is a total order across sources.
   */
  async getCustomerActivity(customerId: string, query: { limit?: number; cursor?: string }) {
    const customer = await this.prisma.user.findFirst({
      where: {
        id: customerId,
        role: UserRole.CUSTOMER,
      },
    });

    if (!customer) {
      throw new NotFoundException(`Customer with ID ${customerId} not found`);
    }

    const limit = Math.min(Math.max(Math.floor(query.limit ?? 20), 1), 100);
    const cursor = query.cursor ? decodeActivityCursor(query.cursor) : null;
    const take = limit + 1;

    /** Rows of a source (timeline prefix `p`) strictly older than the cursor, in (date desc, id desc) order. */
    const olderThan = (prefix: string, dateField: "createdAt" | "updatedAt") => {
      if (!cursor) return {};
      const at = new Date(cursor.d);
      const [cp, ...rest] = [cursor.i.slice(0, 4), cursor.i.slice(4)];
      const cursorRowId = rest.join("");
      if (prefix < cp) return { [dateField]: { lte: at } };
      if (prefix > cp) return { [dateField]: { lt: at } };
      return { OR: [{ [dateField]: { lt: at } }, { [dateField]: at, id: { lt: cursorRowId } }] };
    };
    const order = (dateField: "createdAt" | "updatedAt") => [{ [dateField]: "desc" as const }, { id: "desc" as const }];

    const [orders, refunded, history, reviews] = await Promise.all([
      this.prisma.order.findMany({
        where: { userId: customerId, ...olderThan("ord-", "createdAt") },
        orderBy: order("createdAt"),
        take,
      }),
      this.prisma.order.findMany({
        where: {
          userId: customerId,
          // AND, not a spread: olderThan() may carry its own OR (same-source tie-break) and must not replace this one
          AND: [
            { OR: [{ status: OrderStatus.REFUNDED }, { paymentStatus: PaymentStatus.REFUNDED }] },
            olderThan("ref-", "updatedAt"),
          ],
        },
        orderBy: order("updatedAt"),
        take,
      }),
      this.prisma.orderStatusHistory.findMany({
        where: { order: { userId: customerId }, ...olderThan("osh-", "createdAt") },
        include: { order: { select: { id: true, orderNumber: true } } },
        orderBy: order("createdAt"),
        take,
      }),
      this.prisma.review.findMany({
        where: { customerId, ...olderThan("rev-", "createdAt") },
        include: { product: true },
        orderBy: order("createdAt"),
        take,
      }),
    ]);

    type Item = { id: string; type: string; title: string; date: Date; details?: Record<string, unknown> };
    const timeline: Item[] = [];
    const older = (item: Item) =>
      !cursor ||
      item.date.getTime() < new Date(cursor.d).getTime() ||
      (item.date.getTime() === new Date(cursor.d).getTime() && item.id < cursor.i);

    timeline.push({
      id: `reg-${customer.id}`,
      type: "REGISTRATION",
      title: "Customer Account Registered",
      date: customer.createdAt,
      details: { email: customer.email, name: customer.fullName },
    });
    for (const o of orders) {
      timeline.push({
        id: `ord-${o.id}`,
        type: "ORDER_PLACED",
        title: `Placed Order #${o.orderNumber}`,
        date: o.createdAt,
        details: {
          orderId: o.id,
          orderNumber: o.orderNumber,
          totalAmount: Number(o.totalAmount),
          status: o.status,
          paymentStatus: o.paymentStatus,
        },
      });
    }
    for (const o of refunded) {
      timeline.push({
        id: `ref-${o.id}`,
        type: "REFUND",
        title: `Refund Processed for Order #${o.orderNumber}`,
        date: o.updatedAt,
        details: { orderId: o.id, orderNumber: o.orderNumber, totalAmount: Number(o.totalAmount) },
      });
    }
    for (const h of history) {
      timeline.push({
        id: `osh-${h.id}`,
        type: "STATUS_CHANGE",
        title: `Order #${h.order.orderNumber} status changed to ${h.status}`,
        date: h.createdAt,
        details: { orderId: h.order.id, orderNumber: h.order.orderNumber, status: h.status, notes: h.notes },
      });
    }
    for (const r of reviews) {
      timeline.push({
        id: `rev-${r.id}`,
        type: "REVIEW",
        title: `Reviewed Product: ${r.product?.name ?? "Product"}`,
        date: r.createdAt,
        details: {
          reviewId: r.id,
          productId: r.productId,
          productName: r.product?.name,
          rating: r.rating,
          comment: r.comment,
        },
      });
    }

    const sorted = timeline
      .filter(older)
      .sort((a, b) => b.date.getTime() - a.date.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const hasMore = sorted.length > limit;
    const data = sorted.slice(0, limit);
    const last = data[data.length - 1];
    return {
      data,
      meta: { limit, hasMore, nextCursor: hasMore && last ? encodeActivityCursor(last.date, last.id) : null },
    };
  }

  /**
   * T8: the customer's own copy of their personal data (Egypt PDPL right of access). Returns ONLY what the customer gave us or did:
   * account basics, their orders (with the shipping details they typed, amounts, status), wishlist, reviews and deletion requests.
   * Never returned: password hash, tokens, 2FA material, internal notes, audit entries, IP addresses, other people's data.
   */
  async exportOwnData(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        fullName: true,
        email: true,
        role: true,
        createdAt: true,
        emailVerifiedAt: true,
        lastLoginAt: true,
        deletedAt: true,
      },
    });
    if (!user || user.deletedAt) throw new NotFoundException("User not found");
    if (user.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Data export is only available to customers");
    }

    const take = 1000; // a personal export never needs more; bounds the work per request
    const [orders, wishlist, reviews, deletionRequests] = await Promise.all([
      this.prisma.order.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        take,
        select: {
          orderNumber: true,
          createdAt: true,
          status: true,
          paymentStatus: true,
          paymentMethod: true,
          subtotal: true,
          discount: true,
          shippingFee: true,
          codFee: true,
          totalAmount: true,
          customerName: true,
          customerEmail: true,
          shippingAddress: true,
          shippingCity: true,
          shippingCountry: true,
          shippingPhone: true,
          shippingZipCode: true,
          notes: true,
          marketingOptIn: true,
          adsConsent: true,
          carrier: true,
          trackingNumber: true,
          items: {
            select: {
              quantity: true,
              unitPrice: true,
              totalPrice: true,
              productVariant: { select: { sku: true, product: { select: { name: true } } } },
            },
          },
        },
      }),
      this.prisma.wishlistItem.findMany({
        where: { customerId: userId },
        take,
        select: { createdAt: true, product: { select: { name: true, slug: true } } },
      }),
      this.prisma.review.findMany({
        where: { customerId: userId },
        take,
        select: {
          createdAt: true,
          rating: true,
          comment: true,
          authorName: true,
          isApproved: true,
          product: { select: { name: true } },
        },
      }),
      this.prisma.dataDeletionRequest.findMany({
        where: { userId },
        take: 50,
        select: { createdAt: true, status: true, reason: true },
      }),
    ]);

    await this.auditLogService.record({
      userId,
      action: "customer.data_export",
      entityType: "User",
      entityId: userId,
      changes: { orders: orders.length, wishlist: wishlist.length, reviews: reviews.length },
    });

    return {
      exportedAt: new Date().toISOString(),
      account: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        createdAt: user.createdAt,
        emailVerifiedAt: user.emailVerifiedAt,
        lastLoginAt: user.lastLoginAt,
      },
      orders,
      wishlist,
      reviews,
      deletionRequests,
      note: "Guest orders placed without an account are not listed here; contact support with the order number.",
    };
  }

  async createDeletionRequest(userId: string, dto: CreateDeletionRequestDto) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (user.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Data deletion requests can only be created by customers");
    }

    const existing = await this.prisma.dataDeletionRequest.findFirst({
      where: { userId, status: DeletionRequestStatus.PENDING },
    });

    if (existing) {
      return existing;
    }

    let request;
    try {
      request = await this.prisma.dataDeletionRequest.create({
        data: {
          userId,
          reason: dto.reason,
          status: DeletionRequestStatus.PENDING,
        },
      });
    } catch (error) {
      // RIV-REV-083: the partial unique index (one PENDING row per user) turned a parallel submission into a conflict:
      // answer exactly like the sequential "already pending" case, with no database detail.
      if (!isPrismaErrorCode(error, "P2002")) throw error;
      const winner = await this.prisma.dataDeletionRequest.findFirst({
        where: { userId, status: DeletionRequestStatus.PENDING },
      });
      if (winner) return winner;
      throw error;
    }

    await this.auditLogService.record({
      userId,
      action: "customer.data_deletion.request",
      entityType: "DataDeletionRequest",
      entityId: request.id,
      changes: dto,
    });

    return request;
  }

  async findDeletionRequests(query: ListDeletionRequestsQueryDto) {
    const { page, limit, skip, take } = resolvePagination(query);
    const { status } = query;

    const where: Prisma.DataDeletionRequestWhereInput = {
      ...(status ? { status } : {}),
    };

    const [data, total] = await Promise.all([
      this.prisma.dataDeletionRequest.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.dataDeletionRequest.count({ where }),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async approveDeletionRequest(id: string, actorUserId?: string) {
    const request = await this.prisma.dataDeletionRequest.findUnique({
      where: { id },
      include: { user: true },
    });

    if (!request) {
      throw new NotFoundException(`Data deletion request ${id} not found`);
    }

    if (request.status !== DeletionRequestStatus.PENDING) {
      throw new ConflictException("Data deletion request has already been processed");
    }

    const targetUserId = request.userId;
    const targetUser = request.user;

    if (!targetUser || targetUser.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Only customer data deletion requests can be approved");
    }

    // One transaction: claim the request (compare-and-set on PENDING) -> lock the customer -> eligibility -> anonymise.
    // Any refusal rolls the claim back, so a rejected approval leaves the request PENDING and the data untouched.
    const updatedRequest = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.dataDeletionRequest.updateMany({
        where: { id, status: DeletionRequestStatus.PENDING },
        data: { status: DeletionRequestStatus.APPROVED, processedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new ConflictException("Data deletion request has already been processed");
      }
      await assertCustomerMayBeErased(tx, targetUserId);
      await anonymizeCustomer(tx, targetUserId);
      return tx.dataDeletionRequest.findUniqueOrThrow({ where: { id } });
    });

    // Written only after the winning transaction committed; a losing call threw above and records nothing.
    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.data_deletion.approve",
      entityType: "DataDeletionRequest",
      entityId: id,
      changes: { anonymizedUserId: targetUserId },
    });

    return updatedRequest;
  }

  async rejectDeletionRequest(id: string, dto: RejectDeletionRequestDto, actorUserId?: string) {
    const request = await this.prisma.dataDeletionRequest.findUnique({
      where: { id },
    });

    if (!request) {
      throw new NotFoundException(`Data deletion request ${id} not found`);
    }

    if (request.status !== DeletionRequestStatus.PENDING) {
      throw new ConflictException("Data deletion request has already been processed");
    }

    const claimed = await this.prisma.dataDeletionRequest.updateMany({
      where: { id, status: DeletionRequestStatus.PENDING },
      data: {
        status: DeletionRequestStatus.REJECTED,
        adminNotes: dto.adminNotes,
        processedAt: new Date(),
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException("Data deletion request has already been processed");
    }
    const updatedRequest = await this.prisma.dataDeletionRequest.findUniqueOrThrow({ where: { id } });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.data_deletion.reject",
      entityType: "DataDeletionRequest",
      entityId: id,
      changes: dto,
    });

    return updatedRequest;
  }

  async blockCustomer(id: string, actorUserId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    if (user.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Admins or staff accounts cannot be blocked or deleted");
    }

    await this.prisma.user.update({
      where: { id },
      data: {
        isBlocked: true,
        isActive: false,
      },
    });

    await this.prisma.refreshToken.deleteMany({
      where: { userId: id },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.block",
      entityType: "User",
      entityId: id,
      changes: { isBlocked: true, isActive: false },
    });

    return this.findOne(id);
  }

  async unblockCustomer(id: string, actorUserId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    // RIV-REV-086: deletedAt is terminal. An anonymised account is never reactivated (and its data is never restored).
    if (user.deletedAt) {
      throw new BadRequestException("A deleted customer cannot be unblocked");
    }

    if (user.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Admins or staff accounts cannot be blocked or deleted");
    }

    const reactivated = await this.prisma.user.updateMany({
      where: { id, deletedAt: null },
      data: {
        isBlocked: false,
        isActive: true,
      },
    });
    if (reactivated.count !== 1) {
      throw new BadRequestException("A deleted customer cannot be unblocked");
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.unblock",
      entityType: "User",
      entityId: id,
      changes: { isBlocked: false, isActive: true },
    });

    return this.findOne(id);
  }

  async deleteCustomer(id: string, actorUserId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        orders: {
          select: {
            totalAmount: true,
            paymentStatus: true,
            status: true,
            shippingPhone: true,
            createdAt: true,
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    if (user.role !== UserRole.CUSTOMER) {
      throw new BadRequestException("Admins or staff accounts cannot be blocked or deleted");
    }

    const metricsBefore = this.mapCustomerMetrics(user);

    // Same guard and same anonymisation as the request approval (RIV-REV-080/085): one policy, checked inside the transaction.
    await this.prisma.$transaction(async (tx) => {
      await assertCustomerMayBeErased(tx, id);
      await anonymizeCustomer(tx, id, { clearBlocked: true });
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.delete",
      entityType: "User",
      entityId: id,
      changes: { deletedAt: new Date() },
    });

    return {
      ...metricsBefore,
      name: "Anonymized User",
      email: `anonymized_${id}@deleted.local`,
      phone: null,
    };
  }

  async sendCustomerEmail(id: string, dto: SendCustomerEmailDto, actorUserId?: string) {
    const user = await this.prisma.user.findFirst({
      where: { id, role: UserRole.CUSTOMER },
    });

    if (!user) {
      throw new NotFoundException(`Customer with ID ${id} not found`);
    }

    if (!user.email || user.deletedAt !== null || user.email.startsWith("anonymized_")) {
      throw new BadRequestException("Customer has no email or was anonymized");
    }

    if (!process.env.EMAIL_PROVIDER_API_KEY || !process.env.EMAIL_PROVIDER_API_URL) {
      throw new ServiceUnavailableException("Email provider is not configured");
    }

    const htmlBody = `<p>${escapeHtml(dto.message).replace(/\n/g, "<br>")}</p>`;

    try {
      await this.emailService.sendEmail({
        to: user.email,
        subject: dto.subject,
        html: htmlBody,
        text: dto.message,
      });
    } catch {
      throw new BadGatewayException("Email provider failed to send message");
    }

    await this.auditLogService.record({
      userId: actorUserId,
      action: "customer.email.send",
      entityType: "User",
      entityId: id,
      changes: {
        subjectLength: dto.subject.length,
        messageLength: dto.message.length,
      },
    });

    return { success: true };
  }
}
