import { queryCustomerIdsByTier } from "../customers/customer-tier-query";
import { buildOrderSearchWhere } from "../orders/order-search";
import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { Prisma, UserRole } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { XLSX_MIME, generateCsvReport, generateXlsxReport } from "./csv-generator.util";
import { ExportCustomersQueryDto } from "./dto/export-customers-query.dto";
import { ExportOrdersQueryDto } from "./dto/export-orders-query.dto";
import { ExportPaymentsQueryDto } from "./dto/export-payments-query.dto";
import { generatePdfReport } from "./pdf-generator.util";

export const MAX_EXPORT_ROWS = 5000;

@Injectable()
export class ExportService {
  private readonly logger = new Logger(ExportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async exportOrders(
    query: ExportOrdersQueryDto,
    actorUserId: string,
  ): Promise<{
    buffer: Buffer;
    filename: string;
    mimeType: string;
    totalMatched: number;
    count: number;
    truncated: boolean;
  }> {
    const format = (query.format ?? "csv").toLowerCase();
    if (format !== "csv" && format !== "xlsx" && format !== "pdf") {
      throw new BadRequestException("Format must be 'csv', 'xlsx' or 'pdf'");
    }

    const where: Prisma.OrderWhereInput = {};
    if (query.status) {
      where.status = query.status;
    }
    if (query.paymentStatus) {
      where.paymentStatus = query.paymentStatus;
    }
    // RIV-REV-034: the same search as the list, so the file matches the filtered screen.
    const searchWhere = buildOrderSearchWhere(query.search);
    if (searchWhere) where.OR = searchWhere;

    const startDateStr = query.startDate ?? query.from;
    const endDateStr = query.endDate ?? query.to;

    if (startDateStr || endDateStr) {
      where.createdAt = {};
      if (startDateStr) {
        const start = new Date(startDateStr);
        if (isNaN(start.getTime())) throw new BadRequestException("Invalid startDate/from parameter");
        where.createdAt.gte = start;
      }
      if (endDateStr) {
        const end = new Date(endDateStr);
        if (isNaN(end.getTime())) throw new BadRequestException("Invalid endDate/to parameter");
        where.createdAt.lte = end;
      }
    }

    const totalCount = await this.prisma.order.count({ where });
    if (totalCount > MAX_EXPORT_ROWS) {
      this.logger.warn(
        `Orders export exceeded ${MAX_EXPORT_ROWS} rows limit (${totalCount} matched). Truncating output to ${MAX_EXPORT_ROWS}.`,
      );
    }

    const orders = await this.prisma.order.findMany({
      where,
      include: { items: true },
      orderBy: { createdAt: "desc" },
      take: MAX_EXPORT_ROWS,
    });

    let buffer: Buffer;
    let filename: string;
    let mimeType: string;

    if (format === "csv" || format === "xlsx") {
      filename = `orders-export-${Date.now()}.${format}`;
      mimeType = format === "xlsx" ? XLSX_MIME : "text/csv";
      const columns = [
        { header: "Order Number", key: "orderNumber", width: 20 },
        { header: "Status", key: "status", width: 15 },
        { header: "Payment Status", key: "paymentStatus", width: 15 },
        { header: "Customer Name", key: "customerName", width: 20 },
        { header: "Customer Email", key: "customerEmail", width: 25 },
        { header: "Subtotal", key: "subtotal", width: 12 },
        { header: "Discount", key: "discount", width: 12 },
        { header: "Shipping Fee", key: "shippingFee", width: 12 },
        { header: "Total Amount", key: "totalAmount", width: 15 },
        { header: "Items Count", key: "itemsCount", width: 12 },
        { header: "Created At", key: "createdAt", width: 22 },
      ];

      const rows = orders.map((o) => ({
        orderNumber: o.orderNumber,
        status: o.status,
        paymentStatus: o.paymentStatus,
        customerName: o.customerName ?? "",
        customerEmail: o.customerEmail ?? "",
        subtotal: o.subtotal.toString(),
        discount: o.discount.toString(),
        shippingFee: o.shippingFee.toString(),
        totalAmount: o.totalAmount.toString(),
        itemsCount: o.items.length,
        createdAt: o.createdAt.toISOString(),
      }));

      buffer =
        format === "xlsx"
          ? await generateXlsxReport("Orders", columns, rows)
          : await generateCsvReport("Orders", columns, rows);
    } else {
      filename = `orders-export-${Date.now()}.pdf`;
      mimeType = "application/pdf";
      const headers = ["Order #", "Status", "Payment", "Customer Name", "Email", "Total", "Items", "Created At"];
      const rows = orders.map((o) => [
        o.orderNumber,
        o.status,
        o.paymentStatus,
        o.customerName ?? "N/A",
        o.customerEmail ?? "N/A",
        `${o.totalAmount.toString()} EGP`,
        o.items.length,
        o.createdAt.toISOString().slice(0, 10),
      ]);

      buffer = await generatePdfReport({
        title: "Orders Export Report",
        headers,
        rows,
        footerText:
          totalCount > MAX_EXPORT_ROWS ? `Showing top ${MAX_EXPORT_ROWS} of ${totalCount} records` : undefined,
      });
    }

    if (actorUserId) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "export.orders",
        entityType: "Order",
        entityId: "export",
        changes: {
          format,
          count: orders.length,
          totalMatched: totalCount,
          truncated: totalCount > MAX_EXPORT_ROWS,
          // the search text itself is not logged (it can be an e-mail address or a phone number)
          filters: {
            status: query.status,
            paymentStatus: query.paymentStatus,
            startDate: startDateStr,
            endDate: endDateStr,
            hasSearch: Boolean(query.search?.trim()),
          },
        },
      });
    }

    return {
      buffer,
      filename,
      mimeType,
      totalMatched: totalCount,
      count: orders.length,
      truncated: totalCount > MAX_EXPORT_ROWS,
    };
  }

  async exportCustomers(
    query: ExportCustomersQueryDto,
    actorUserId: string,
  ): Promise<{
    buffer: Buffer;
    filename: string;
    mimeType: string;
    totalMatched: number;
    count: number;
    truncated: boolean;
  }> {
    const format = (query.format ?? "csv").toLowerCase();
    if (format !== "csv" && format !== "xlsx" && format !== "pdf") {
      throw new BadRequestException("Format must be 'csv', 'xlsx' or 'pdf'");
    }

    const where: Prisma.UserWhereInput = { role: UserRole.CUSTOMER };

    // Same search rule as the customers list (GET /admin/customers): name or e-mail contains the text.
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { fullName: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
      ];
    }

    const startDateStr = query.startDate ?? query.from;
    const endDateStr = query.endDate ?? query.to;

    if (startDateStr || endDateStr) {
      where.createdAt = {};
      if (startDateStr) {
        const start = new Date(startDateStr);
        if (isNaN(start.getTime())) throw new BadRequestException("Invalid startDate/from parameter");
        where.createdAt.gte = start;
      }
      if (endDateStr) {
        const end = new Date(endDateStr);
        if (isNaN(end.getTime())) throw new BadRequestException("Invalid endDate/to parameter");
        where.createdAt.lte = end;
      }
    }

    let customers: Array<{
      id: string;
      fullName: string;
      email: string;
      emailVerifiedAt: Date | null;
      createdAt: Date;
    }>;
    let totalCount: number;
    if (query.tier) {
      // RIV-REV-003: the tier comes from what each customer spent, decided by the database with the same definition as the
      // list (customer-tier-query.ts); only the first MAX_EXPORT_ROWS matches are loaded.
      const { ids, total } = await queryCustomerIdsByTier(this.prisma, {
        tier: query.tier,
        search,
        createdFrom: startDateStr ? new Date(startDateStr) : undefined,
        createdTo: endDateStr ? new Date(endDateStr) : undefined,
        skip: 0,
        take: MAX_EXPORT_ROWS,
      });
      const rows = ids.length
        ? await this.prisma.user.findMany({
            where: { id: { in: ids } },
            select: { id: true, fullName: true, email: true, emailVerifiedAt: true, createdAt: true },
          })
        : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      customers = ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []));
      totalCount = total;
    } else {
      totalCount = await this.prisma.user.count({ where });
      customers = await this.prisma.user.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: MAX_EXPORT_ROWS,
      });
    }
    if (totalCount > MAX_EXPORT_ROWS) {
      this.logger.warn(
        `Customers export exceeded ${MAX_EXPORT_ROWS} rows limit (${totalCount} matched). Truncating output to ${MAX_EXPORT_ROWS}.`,
      );
    }

    let buffer: Buffer;
    let filename: string;
    let mimeType: string;

    if (format === "csv" || format === "xlsx") {
      filename = `customers-export-${Date.now()}.${format}`;
      mimeType = format === "xlsx" ? XLSX_MIME : "text/csv";

      const columns = [
        { header: "ID", key: "id", width: 25 },
        { header: "Full Name", key: "fullName", width: 25 },
        { header: "Email", key: "email", width: 30 },
        { header: "Verified At", key: "verifiedAt", width: 22 },
        { header: "Created At", key: "createdAt", width: 22 },
      ];

      const rows = customers.map((c) => ({
        id: c.id,
        fullName: c.fullName,
        email: c.email,
        verifiedAt: c.emailVerifiedAt ? c.emailVerifiedAt.toISOString() : "Unverified",
        createdAt: c.createdAt.toISOString(),
      }));

      buffer =
        format === "xlsx"
          ? await generateXlsxReport("Customers", columns, rows)
          : await generateCsvReport("Customers", columns, rows);
    } else {
      filename = `customers-export-${Date.now()}.pdf`;
      mimeType = "application/pdf";

      const headers = ["ID", "Full Name", "Email", "Verified At", "Created At"];
      const rows = customers.map((c) => [
        c.id,
        c.fullName,
        c.email,
        c.emailVerifiedAt ? c.emailVerifiedAt.toISOString().slice(0, 10) : "Unverified",
        c.createdAt.toISOString().slice(0, 10),
      ]);

      buffer = await generatePdfReport({
        title: "Customers Export Report",
        headers,
        rows,
        footerText:
          totalCount > MAX_EXPORT_ROWS ? `Showing top ${MAX_EXPORT_ROWS} of ${totalCount} records` : undefined,
      });
    }

    if (actorUserId) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "export.customers",
        entityType: "User",
        entityId: "export",
        changes: {
          format,
          count: customers.length,
          totalMatched: totalCount,
          truncated: totalCount > MAX_EXPORT_ROWS,
          // the search text itself is not logged (it can be an e-mail address)
          filters: { startDate: startDateStr, endDate: endDateStr, tier: query.tier, hasSearch: Boolean(search) },
        },
      });
    }

    return {
      buffer,
      filename,
      mimeType,
      totalMatched: totalCount,
      count: customers.length,
      truncated: totalCount > MAX_EXPORT_ROWS,
    };
  }

  async exportPayments(
    query: ExportPaymentsQueryDto,
    actorUserId: string,
  ): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
    const format = (query.format ?? "csv").toLowerCase();
    if (format !== "csv" && format !== "xlsx" && format !== "pdf") {
      throw new BadRequestException("Format must be 'csv', 'xlsx' or 'pdf'");
    }

    const where: Prisma.OrderWhereInput = {};
    if (query.paymentStatus) {
      where.paymentStatus = query.paymentStatus;
    }

    const startDateStr = query.startDate ?? query.from;
    const endDateStr = query.endDate ?? query.to;

    if (startDateStr || endDateStr) {
      where.createdAt = {};
      if (startDateStr) {
        const start = new Date(startDateStr);
        if (isNaN(start.getTime())) throw new BadRequestException("Invalid startDate/from parameter");
        where.createdAt.gte = start;
      }
      if (endDateStr) {
        const end = new Date(endDateStr);
        if (isNaN(end.getTime())) throw new BadRequestException("Invalid endDate/to parameter");
        where.createdAt.lte = end;
      }
    }

    const totalCount = await this.prisma.order.count({ where });
    if (totalCount > MAX_EXPORT_ROWS) {
      this.logger.warn(
        `Payments export exceeded ${MAX_EXPORT_ROWS} rows limit (${totalCount} matched). Truncating output to ${MAX_EXPORT_ROWS}.`,
      );
    }

    const payments = await this.prisma.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: MAX_EXPORT_ROWS,
    });

    let buffer: Buffer;
    let filename: string;
    let mimeType: string;

    if (format === "csv" || format === "xlsx") {
      filename = `payments-export-${Date.now()}.${format}`;
      mimeType = format === "xlsx" ? XLSX_MIME : "text/csv";

      const columns = [
        { header: "Order Number", key: "orderNumber", width: 20 },
        { header: "Customer Name", key: "customerName", width: 20 },
        { header: "Customer Email", key: "customerEmail", width: 25 },
        { header: "Payment Status", key: "paymentStatus", width: 15 },
        { header: "Total Amount", key: "totalAmount", width: 15 },
        { header: "Payment Ref ID", key: "paymentRefId", width: 25 },
        { header: "Created At", key: "createdAt", width: 22 },
      ];

      const rows = payments.map((p) => ({
        orderNumber: p.orderNumber,
        customerName: p.customerName ?? "",
        customerEmail: p.customerEmail ?? "",
        paymentStatus: p.paymentStatus,
        totalAmount: p.totalAmount.toString(),
        paymentRefId: p.paymobTransactionId || p.paymobIntentionId || p.paymentSessionId || "N/A",
        createdAt: p.createdAt.toISOString(),
      }));

      buffer =
        format === "xlsx"
          ? await generateXlsxReport("Payments", columns, rows)
          : await generateCsvReport("Payments", columns, rows);
    } else {
      filename = `payments-export-${Date.now()}.pdf`;
      mimeType = "application/pdf";

      const headers = [
        "Order #",
        "Customer Name",
        "Email",
        "Payment Status",
        "Total Amount",
        "Payment Ref ID",
        "Created At",
      ];

      const rows = payments.map((p) => [
        p.orderNumber,
        p.customerName ?? "N/A",
        p.customerEmail ?? "N/A",
        p.paymentStatus,
        `${p.totalAmount.toString()} EGP`,
        p.paymobTransactionId || p.paymobIntentionId || p.paymentSessionId || "N/A",
        p.createdAt.toISOString().slice(0, 10),
      ]);

      buffer = await generatePdfReport({
        title: "Payments Export Report",
        headers,
        rows,
        footerText:
          totalCount > MAX_EXPORT_ROWS ? `Showing top ${MAX_EXPORT_ROWS} of ${totalCount} records` : undefined,
      });
    }

    if (actorUserId) {
      await this.auditLogService.record({
        userId: actorUserId,
        action: "export.payments",
        entityType: "Payment",
        entityId: "export",
        changes: {
          format,
          count: payments.length,
          totalMatched: totalCount,
          truncated: totalCount > MAX_EXPORT_ROWS,
          filters: { paymentStatus: query.paymentStatus, startDate: startDateStr, endDate: endDateStr },
        },
      });
    }

    return { buffer, filename, mimeType };
  }
}
