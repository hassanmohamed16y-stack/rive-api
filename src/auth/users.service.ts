import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { assertPasswordFitsBcrypt } from "../common/validators/password-bytes";
import { Prisma } from "../generated/prisma/client";
import * as bcrypt from "bcrypt";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { buildPaginationMeta, resolvePagination } from "../common/utils/pagination";
import { randomUUID } from "crypto";
import { CreateUserDto } from "./dto/create-user.dto";
import { normalizeUsername } from "./username.util";
import { toSafeUser } from "./safe-user";
import { UpdateUserDto } from "./dto/update-user.dto";
import { assertMayGrantRole, assertMayManageAccount, loadActor } from "./privilege";

/** Advisory-lock key that serializes every change able to remove an active Full Admin. */
const LAST_FULL_ADMIN_LOCK_KEY = "rive:last-full-admin";

/** Staff accounts: admins, or anyone holding a dashboard role. Customers are excluded. */
const STAFF_ONLY: Prisma.UserWhereInput = {
  OR: [{ role: "ADMIN" }, { roleId: { not: null } }],
};

function isStaffAccount(user: { role?: string | null; roleId?: string | null }): boolean {
  return user.role === "ADMIN" || Boolean(user.roleId);
}

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  private sanitizeUser<T extends object>(user: T) {
    return toSafeUser(user);
  }

  async findAllUsers(pagination: { page?: number; limit?: number }, search?: string, roleId?: string) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const where: Prisma.UserWhereInput = {
      AND: [
        STAFF_ONLY,
        ...(roleId ? [{ roleId }] : []),
        ...(search
          ? [
              {
                OR: [
                  { fullName: { contains: search, mode: "insensitive" as const } },
                  { email: { contains: search, mode: "insensitive" as const } },
                  { username: { contains: search, mode: "insensitive" as const } },
                ],
              },
            ]
          : []),
      ],
    };

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        include: {
          roleRecord: {
            select: {
              id: true,
              name: true,
              label: true,
            },
          },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take,
      }),
      this.prisma.user.count({ where }),
    ]);

    return {
      data: users.map((u) => this.sanitizeUser(u)),
      meta: buildPaginationMeta(page, limit, total),
    };
  }

  async createUser(dto: CreateUserDto, performingUserId: string) {
    // RIV-REV-069: authority is checked here, in the service, from the database - before anything else happens.
    const actor = await loadActor(this.prisma, performingUserId);
    if (dto.roleId) {
      const wanted = await this.prisma.role.findUnique({
        where: { id: dto.roleId },
        include: { permissions: { include: { permission: { select: { key: true } } } } },
      });
      if (!wanted) throw new NotFoundException(`Role with ID ${dto.roleId} not found`);
      assertMayGrantRole(actor, wanted);
    }
    const username = normalizeUsername(dto.username) || undefined;
    if (!dto.email && !username) {
      throw new BadRequestException("Either an email or a username is required");
    }

    // Staff created with a username only get an internal placeholder address
    // (".invalid" is reserved and can never receive mail or collide with a real one).
    const email = (dto.email?.trim() || `${randomUUID()}@staff.rive.invalid`).toLowerCase();

    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException("User with this email already exists");
    }

    if (username) {
      const existingUsername = await this.prisma.user.findUnique({
        where: { username },
      });
      if (existingUsername) {
        throw new ConflictException("User with this username already exists");
      }
    }

    if (dto.roleId) {
      const role = await this.prisma.role.findUnique({
        where: { id: dto.roleId },
      });
      if (!role) {
        throw new NotFoundException(`Role with ID ${dto.roleId} not found`);
      }
    }

    assertPasswordFitsBcrypt(dto.password);
    const hashedPassword = await bcrypt.hash(dto.password, 12);

    const user = await this.prisma.user.create({
      data: {
        fullName: dto.name.trim(),
        email,
        username,
        passwordHash: hashedPassword,
        role: dto.roleId ? "ADMIN" : "CUSTOMER",
        roleId: dto.roleId,
        isActive: true,
      },
      include: {
        roleRecord: {
          select: {
            id: true,
            name: true,
            label: true,
          },
        },
      },
    });

    await this.auditLogService.record({
      userId: performingUserId,
      action: "user.created",
      entityType: "User",
      entityId: user.id,
      changes: { email: user.email, username: user.username, roleId: user.roleId },
    });

    return this.sanitizeUser(user);
  }

  async updateUser(targetUserId: string, dto: UpdateUserDto, performingUser: { id: string; permissions?: string[] }) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      include: { roleRecord: { include: { permissions: { include: { permission: { select: { key: true } } } } } } },
    });

    if (!targetUser || !isStaffAccount(targetUser)) {
      throw new NotFoundException(`User with ID ${targetUserId} not found`);
    }

    // RIV-REV-069: who may touch this account, and which role may be given - decided from the database, not the request.
    const actor = await loadActor(this.prisma, performingUser.id);
    assertMayManageAccount(actor, targetUser);
    if (dto.roleId) {
      const wanted = await this.prisma.role.findUnique({
        where: { id: dto.roleId },
        include: { permissions: { include: { permission: { select: { key: true } } } } },
      });
      if (!wanted) throw new NotFoundException(`Role with ID ${dto.roleId} not found`);
      assertMayGrantRole(actor, wanted);
    }

    // Safety check: Prevent self-role modification unless Full Admin acting on someone else
    if (targetUserId === performingUser.id && dto.roleId !== undefined && dto.roleId !== targetUser.roleId) {
      throw new ForbiddenException("Users cannot modify their own role");
    }

    // Safety check: Prevent disabling or demoting the last active Full Admin. The check and the change run in ONE
    // transaction under a lock (RIV-REV-039), so two admins cannot each pass the check and then remove each other.
    const removesFullAdmin =
      (dto.isActive === false || (dto.roleId !== undefined && dto.roleId !== targetUser.roleId)) &&
      targetUser.roleRecord?.name === "full_admin" &&
      targetUser.isActive;

    if (dto.roleId) {
      const role = await this.prisma.role.findUnique({
        where: { id: dto.roleId },
      });
      if (!role) {
        throw new NotFoundException(`Role with ID ${dto.roleId} not found`);
      }
    }

    const updatedUser = await this.guardLastFullAdmin(removesFullAdmin, targetUserId, async (db) => {
      const updated = await db.user.update({
        where: { id: targetUserId },
        data: {
          ...(dto.name ? { fullName: dto.name.trim() } : {}),
          ...(dto.roleId !== undefined ? { roleId: dto.roleId } : {}),
          ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        },
        include: {
          roleRecord: {
            select: {
              id: true,
              name: true,
              label: true,
            },
          },
        },
      });
      await this.auditLogService.recordStrict(
        {
          userId: performingUser.id,
          action: "user.updated",
          entityType: "User",
          entityId: updated.id,
          changes: { name: dto.name, roleId: dto.roleId, isActive: dto.isActive },
        },
        db,
      );
      return updated;
    });

    return this.sanitizeUser(updatedUser);
  }

  async disableUser(targetUserId: string, performingUser: { id: string; permissions?: string[] }) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      include: { roleRecord: { include: { permissions: { include: { permission: { select: { key: true } } } } } } },
    });

    if (!targetUser || !isStaffAccount(targetUser)) {
      throw new NotFoundException(`User with ID ${targetUserId} not found`);
    }

    assertMayManageAccount(await loadActor(this.prisma, performingUser.id), targetUser);

    const updatedUser = await this.guardLastFullAdmin(
      targetUser.roleRecord?.name === "full_admin" && targetUser.isActive,
      targetUserId,
      async (db) => {
        const updated = await db.user.update({
          where: { id: targetUserId },
          // Keep the account visible (not soft-deleted) so it can be re-activated later.
          data: { isActive: false },
          include: { roleRecord: { select: { id: true, name: true, label: true } } },
        });
        await this.auditLogService.recordStrict(
          {
            userId: performingUser.id,
            action: "user.disabled",
            entityType: "User",
            entityId: updated.id,
            changes: { isActive: false },
          },
          db,
        );
        return updated;
      },
    );

    return this.sanitizeUser(updatedUser);
  }

  async deleteUser(targetUserId: string, performingUser: { id: string; permissions?: string[] }) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      include: { roleRecord: { include: { permissions: { include: { permission: { select: { key: true } } } } } } },
    });

    if (!targetUser || !isStaffAccount(targetUser)) {
      throw new NotFoundException(`User with ID ${targetUserId} not found`);
    }

    assertMayManageAccount(await loadActor(this.prisma, performingUser.id), targetUser);

    await this.guardLastFullAdmin(
      targetUser.roleRecord?.name === "full_admin" && targetUser.isActive,
      targetUserId,
      async (db) => {
        await db.user.delete({ where: { id: targetUserId } });
        await this.auditLogService.recordStrict(
          {
            userId: performingUser.id,
            action: "user.delete",
            entityType: "User",
            entityId: targetUserId,
            changes: { deleted: true },
          },
          db,
        );
      },
    );

    return { message: "User deleted successfully" };
  }

  async findAllRoles() {
    return this.prisma.role
      .findMany({
        include: {
          permissions: {
            include: {
              permission: true,
            },
          },
        },
        orderBy: { createdAt: "asc" },
      })
      .then((roles) =>
        roles.map((r) => ({
          id: r.id,
          name: r.name,
          label: r.label,
          createdAt: r.createdAt,
          permissions: r.permissions.map((p) => ({
            id: p.permission.id,
            key: p.permission.key,
            label: p.permission.label,
          })),
        })),
      );
  }

  /**
   * Runs `change` so that the "is there another active Full Admin?" check and the change are one atomic step.
   * A transaction-level advisory lock serializes every change that could remove a Full Admin: the second request
   * waits, then sees the first one's committed result and is refused when it would leave no active Full Admin.
   */
  private async guardLastFullAdmin<T>(
    removesFullAdmin: boolean,
    targetUserId: string,
    change: (db: Prisma.TransactionClient | PrismaService) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      if (removesFullAdmin) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${LAST_FULL_ADMIN_LOCK_KEY}, 0))`;
        await this.ensureNotLastFullAdmin(targetUserId, tx);
      }
      return change(tx);
    });
  }

  private async ensureNotLastFullAdmin(
    userIdToExclude: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const fullAdminRole = await db.role.findUnique({
      where: { name: "full_admin" },
    });

    if (!fullAdminRole) {
      return;
    }

    const remainingFullAdminsCount = await db.user.count({
      where: {
        roleId: fullAdminRole.id,
        isActive: true,
        id: { not: userIdToExclude },
      },
    });

    if (remainingFullAdminsCount === 0) {
      throw new BadRequestException("Cannot disable or demote the last remaining active Full Admin user");
    }
  }
}
