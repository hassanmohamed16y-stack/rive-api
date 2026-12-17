import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { buildPaginationMeta, resolvePagination } from "../common/utils/pagination";

export const AUDIT_DEFAULT_LIMIT = 20;
export const AUDIT_MAX_LIMIT = 100;
export const AUDIT_MAX_PAGE = 1000;

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(private readonly prisma: PrismaService) {}

  async findAll(query?: {
    userId?: string;
    action?: string;
    entityType?: string;
    entityId?: string;
    startDate?: string;
    endDate?: string;
    page?: number;
    limit?: number;
  }) {
    // RIV-REV-064: bounds are enforced HERE, not only in the DTO, so no caller (internal or HTTP) can ask for an
    // unbounded page or an enormous offset.
    const { page, limit, skip, take } = resolvePagination({
      page: clampInt(query?.page, 1, AUDIT_MAX_PAGE, 1),
      limit: clampInt(query?.limit, 1, AUDIT_MAX_LIMIT, AUDIT_DEFAULT_LIMIT),
    });

    const where: Prisma.AuditLogWhereInput = {};

    if (query?.userId?.trim()) {
      where.userId = query.userId.trim();
    }

    if (query?.action?.trim()) {
      where.action = { contains: query.action.trim(), mode: "insensitive" };
    }

    if (query?.entityType?.trim()) {
      where.entityType = { equals: query.entityType.trim(), mode: "insensitive" };
    }

    if (query?.entityId?.trim()) {
      where.entityId = query.entityId.trim();
    }

    if (query?.startDate || query?.endDate) {
      where.createdAt = {
        ...(query?.startDate ? { gte: new Date(query.startDate) } : {}),
        ...(query?.endDate ? { lte: new Date(query.endDate) } : {}),
      };
    }

    const [data, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    return { data, meta: buildPaginationMeta(page, limit, total) };
  }

  async record(entry: {
    userId?: string;
    action: string;
    entityType: string;
    entityId: string;
    changes?: unknown;
  }): Promise<void> {
    try {
      const changes = this.toSerializableJson(entry.changes, entry);
      await this.prisma.auditLog.create({
        data: {
          userId: entry.userId,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          ...(changes !== undefined ? { changes } : {}),
        },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Failed to record audit log for ${entry.entityType}:${entry.entityId} (action=${entry.action}): ${reason}`,
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  /**
   * RIV-REV-040: audit write for SENSITIVE operations. Unlike record(), a failure is NOT swallowed: it throws, and when
   * a transaction client is given the row is written inside the same transaction, so the business change and its audit
   * row commit or roll back together (no privileged change without an audit trail).
   */
  async recordStrict(
    entry: { userId?: string; action: string; entityType: string; entityId: string; changes?: unknown },
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const changes = this.toSerializableJson(entry.changes, entry);
    await db.auditLog.create({
      data: {
        userId: entry.userId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        ...(changes !== undefined ? { changes } : {}),
      },
    });
  }

  /**
   * Guards the `entry.changes as Prisma.InputJsonValue` cast that used to happen unconditionally:
   * confirms the value is actually JSON-serializable (no circular refs, BigInt, etc.) before
   * handing it to Prisma. Non-serializable input is logged and dropped rather than throwing,
   * so a bad `changes` payload never prevents the audit entry itself from being recorded.
   */
  private toSerializableJson(
    changes: unknown,
    entry: { entityType: string; entityId: string; action: string },
  ): Prisma.InputJsonValue | undefined {
    if (changes === undefined) {
      return undefined;
    }
    try {
      return JSON.parse(JSON.stringify(changes)) as Prisma.InputJsonValue;
    } catch (error) {
      this.logger.warn(
        `Audit log changes payload for ${entry.entityType}:${entry.entityId} (action=${entry.action}) is not JSON-serializable and will be omitted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }
}
