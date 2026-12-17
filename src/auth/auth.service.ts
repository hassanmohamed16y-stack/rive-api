import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from "@nestjs/common";
import { loadActor } from "./privilege";
import { assertPasswordFitsBcrypt } from "../common/validators/password-bytes";
import { JwtService } from "@nestjs/jwt";
import { AgentEventsService } from "../agent-events/agent-events.service";
import { Prisma, User } from "../generated/prisma/client";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { buildOtpauthUri, checkTotpDelta, generateTotpSecret } from "./utils/totp.util";
import { AuditLogService } from "../audit-log/audit-log.service";
import { isLocalOnlyEnvironment } from "../common/utils/environment";
import { isPrismaErrorCode } from "../common/utils/prisma-error";
import { EmailService } from "../email/email.service";
import { PrismaService } from "../prisma/prisma.service";
import { buildPaginationMeta, resolvePagination } from "../common/utils/pagination";
import { ChangePasswordDto } from "./dto/change-password.dto";
import { CreateAdminDto } from "./dto/create-admin.dto";
import { LoginDto } from "./dto/login.dto";
import { normalizeUsername } from "./username.util";
import { RegisterDto } from "./dto/register.dto";
import { TwoFactorDisableDto } from "./dto/two-factor-disable.dto";
import { TwoFactorEnableDto } from "./dto/two-factor-enable.dto";
import { TwoFactorSetupDto } from "./dto/two-factor-setup.dto";
import { TwoFactorVerifyDto } from "./dto/two-factor-verify.dto";
import { SensitiveUserField, toSafeUser } from "./safe-user";
import {
  decryptTwoFactorSecret,
  encryptTwoFactorSecret,
  getTwoFactorEncryptionKey,
  isTwoFactorConfigured,
} from "./utils/two-factor-crypto.util";

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A refresh token presented again within this window after it was rotated is almost always a
 * legitimate double request (two browser tabs, a retry after a slow network), not theft. It is
 * rejected, but the user's other sessions are kept. Later reuse still revokes everything.
 */
const REFRESH_REUSE_GRACE_MS = 15_000;
/**
 * P2-B-003 / P3-NEW-1: wrong passwords are counted per (account, caller address). Five wrong ones lock
 * THAT address for this account, so a stranger cannot lock the owner out from the owner's own address.
 * Failures spread over many addresses still add up on the account; at the higher threshold the whole
 * account is locked (brute force from rotating addresses), and the owner gets the existing admin alert.
 */
const ACCOUNT_LOCKOUT_THRESHOLD = 5;
const ACCOUNT_LOCKOUT_ALL_ADDRESSES_THRESHOLD = 25;
const ACCOUNT_LOCKOUT_MS = 15 * 60 * 1000;
/** P2-B-003: a reset token issued less than this long ago is kept (not replaced) by another forgot-password call. */
const PASSWORD_RESET_COOLDOWN_MS = 5 * 60 * 1000;
/** P2-B-003: reset e-mails per account per hour. */
const PASSWORD_RESET_MAX_PER_HOUR = 5;
const loginIpKey = (ip: string | undefined) =>
  crypto
    .createHash("sha256")
    .update(ip?.trim() || "unknown")
    .digest("hex");

// WHY: Running bcrypt comparison against a pre-computed dummy hash when an account does not exist
// prevents timing side-channel attacks that allow attackers to enumerate valid email addresses.
const DUMMY_HASH_FOR_TIMING = bcrypt.hashSync("dummy-password-for-timing-safety", 12);

/** RIV-REV-068: the answer to /register is identical whether or not the e-mail already has an account. */
const GENERIC_REGISTER_MESSAGE =
  "If this email can be registered, the account has been created. Please sign in to continue.";
/** Floor for the unauthenticated e-mail based answers, so "account exists" does not take measurably longer. */
export const ENUMERATION_MIN_RESPONSE_MS = 400;

async function padToMinimum(startedAt: number, minMs = ENUMERATION_MIN_RESPONSE_MS): Promise<void> {
  const remaining = minMs - (Date.now() - startedAt);
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining));
}

const GENERIC_FORGOT_PASSWORD_MESSAGE = "If an account with that email exists, a password reset link has been sent.";

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

type SafeUser = Omit<User, SensitiveUserField>;
type PrismaLike = PrismaService | Prisma.TransactionClient;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly auditLogService: AuditLogService,
    private readonly emailService: EmailService,
    @Optional() private readonly agentEvents?: AgentEventsService,
  ) {}

  /** admin.login for the AI agent (P1-12). Admin accounts only; never blocks login. */
  private async emitAdminLogin(
    user: Pick<User, "id" | "role">,
    success: boolean,
    meta: { ip?: string; userAgent?: string } | undefined,
    extra: Record<string, unknown> = {},
  ) {
    if (!this.agentEvents || user.role !== "ADMIN") return;
    await this.agentEvents.enqueueSafe("admin.login", {
      admin_id: user.id,
      ip: meta?.ip ?? null,
      user_agent: meta?.userAgent?.slice(0, 300) ?? null,
      country: null,
      success,
      ...extra,
    });
    void this.agentEvents.kick();
  }

  /** True when this admin never logged in from this browser in the last 90 days. */
  private async isNewDevice(userId: string, userAgent: string | undefined): Promise<boolean> {
    if (!userAgent) return false;
    try {
      const seen = await this.prisma.refreshToken.findFirst({
        where: {
          userId,
          userAgent: userAgent.slice(0, 300),
          createdAt: { gt: new Date(Date.now() - 90 * 24 * 60 * 60_000) },
        },
        select: { id: true },
      });
      return !seen;
    } catch {
      return false;
    }
  }

  private sanitizeUser(user: User): SafeUser {
    return toSafeUser(user);
  }

  private signAccessToken(user: User & { roleRecord?: { name: string } | null }, sid?: string) {
    return this.jwtService.sign({
      ...(sid ? { sid } : {}),
      sub: user.id,
      userId: user.id,
      id: user.id,
      email: user.email,
      role: user.role,
      roleId: user.roleId,
      roleName: user.roleRecord?.name,
    });
  }

  private hashToken(token: string) {
    return hashToken(token);
  }

  /**
   * Issues a fresh access/refresh token pair for `user`, persisting the refresh token hash.
   *
   * Refresh-token reuse detection (revoking all of the user's sessions when an
   * already-rotated/revoked token is presented again) is implemented in `refresh()`.
   */
  private async issueTokenPair(
    user: User,
    client: PrismaLike = this.prisma,
    session: { sessionId?: string | null; userAgent?: string | null; ip?: string | null } = {},
  ) {
    const refreshToken = crypto.randomBytes(48).toString("hex");
    // One login = one session (device); rotations keep the same sessionId.
    const sessionId = session.sessionId || crypto.randomUUID();
    await client.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: this.hashToken(refreshToken),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        sessionId,
        userAgent: session.userAgent?.slice(0, 300) ?? null,
        ip: session.ip?.slice(0, 64) ?? null,
      },
    });

    return {
      accessToken: this.signAccessToken(user, sessionId),
      refreshToken,
      user: this.sanitizeUser(user),
    };
  }

  /**
   * LEGACY route (POST admin/users). P2b-S2-6: it used to create an account-type ADMIN for anyone holding `users.create`,
   * without ever loading the creator. The creator is now reloaded from the database (never trusted from the request) and
   * only a Full Admin may create an ADMIN account here; staff with a role are created through the users API, which applies
   * the full privilege rules (privilege.ts).
   */
  async createAdminUser(dto: CreateAdminDto, creatorUserId: string) {
    const creator = await loadActor(this.prisma, creatorUserId);
    if ((dto.role ?? "ADMIN") === "ADMIN" && !creator.isFullAdmin) {
      throw new ForbiddenException("Only a Full Admin can create an administrator account through this endpoint");
    }
    const existingUser = await this.prisma.user.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (existingUser) {
      throw new ConflictException("User already exists");
    }

    assertPasswordFitsBcrypt(dto.password);
    const hashedPassword = await bcrypt.hash(dto.password, 12);
    const role = dto.role ?? "ADMIN";

    const user = await this.prisma.user.create({
      data: {
        fullName: dto.fullName.trim(),
        email: dto.email.toLowerCase(),
        passwordHash: hashedPassword,
        role,
        emailVerifiedAt: new Date(),
      },
    });

    await this.auditLogService.record({
      userId: creatorUserId,
      action: "admin.user-created",
      entityType: "User",
      entityId: user.id,
      changes: { email: user.email, role: user.role },
    });

    return this.sanitizeUser(user);
  }

  async findAllUsers(pagination: { page?: number; limit?: number }, search?: string, role?: string) {
    const { page, limit, skip, take } = resolvePagination(pagination);
    const where: Prisma.UserWhereInput = {
      ...(role ? { role: role as any } : {}),
      ...(search
        ? {
            OR: [
              { fullName: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
            ],
          }
        : {}),
    };

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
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

  async findUserByIdForAdmin(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) {
      throw new NotFoundException(`User with ID ${id} was not found`);
    }
    return this.sanitizeUser(user);
  }

  async register(dto: RegisterDto) {
    const startedAt = Date.now();
    const email = dto.email.toLowerCase();
    const existingUser = await this.prisma.user.findUnique({ where: { email } });

    assertPasswordFitsBcrypt(dto.password);
    // The (expensive) hash is computed on BOTH paths so the answer time does not reveal an existing account.
    const hashedPassword = await bcrypt.hash(dto.password, 12);

    if (!existingUser) {
      try {
        await this.prisma.user.create({
          data: { fullName: dto.fullName.trim(), email, passwordHash: hashedPassword, role: "CUSTOMER" },
        });
      } catch (error) {
        // A parallel registration of the same address: answer exactly like any other request.
        if (!isPrismaErrorCode(error, "P2002")) throw error;
      }
    }

    await padToMinimum(startedAt);
    return { message: GENERIC_REGISTER_MESSAGE };
  }

  async login(dto: LoginDto, meta?: { ip?: string; userAgent?: string }) {
    const rawIdentifier = (dto.identifier ?? dto.email ?? "").trim();
    const identifier = rawIdentifier.includes("@") ? rawIdentifier.toLowerCase() : normalizeUsername(rawIdentifier);
    if (!identifier) {
      throw new BadRequestException("Email or username is required");
    }
    // Usernames can never contain "@", so the two lookups cannot be confused.
    const user = await this.prisma.user.findUnique({
      where: identifier.includes("@") ? { email: identifier } : { username: identifier },
    });

    if (!user) {
      // Run comparison against dummy hash to prevent timing attacks.
      await bcrypt.compare(dto.password, DUMMY_HASH_FOR_TIMING);
      throw new UnauthorizedException("Invalid credentials");
    }

    // RIV-REV-068: "blocked" / "locked" is only disclosed to someone who proves they own the account (correct password).
    // Anyone else gets the same 401 as for an unknown e-mail, so these states cannot be used to find accounts.
    if (user.deletedAt) {
      await bcrypt.compare(dto.password, DUMMY_HASH_FOR_TIMING);
      throw new UnauthorizedException("Invalid credentials");
    }

    if (user.isBlocked || !user.isActive) {
      const ownerProved = await bcrypt.compare(dto.password, user.passwordHash);
      if (!ownerProved) throw new UnauthorizedException("Invalid credentials");
      throw new ForbiddenException("Your account has been blocked. Please contact customer support.");
    }

    const ipKey = loginIpKey(meta?.ip);
    const pairLock = await this.prisma.loginLock.findUnique({ where: { userId_ipKey: { userId: user.id, ipKey } } });
    const addressLocked = Boolean(pairLock?.lockedUntil && pairLock.lockedUntil > new Date());
    if (addressLocked || (user.lockedUntil && user.lockedUntil > new Date())) {
      // P2b-S2-5: the SAME work and the SAME answer whether or not the password was right, so a locked account is
      // not a password oracle. The owner learns about the lock from the e-mail/audit trail, not from this response.
      await bcrypt.compare(dto.password, user.passwordHash);
      await this.emitAdminLogin(user, false, meta, { reason: "locked" });
      throw new UnauthorizedException("Invalid credentials");
    }

    const passwordIsValid = await bcrypt.compare(dto.password, user.passwordHash);

    if (!passwordIsValid) {
      // Atomic increment: parallel wrong guesses each count (a read-then-write let a burst of
      // attempts all write the same number and never reach the lockout threshold).
      const counted = await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: { increment: 1 } },
        select: { failedLoginAttempts: true },
      });
      const failedLoginAttempts = counted.failedLoginAttempts;
      const pairCount = await this.prisma.loginLock.upsert({
        where: { userId_ipKey: { userId: user.id, ipKey } },
        create: { userId: user.id, ipKey, failedAttempts: 1 },
        update: { failedAttempts: { increment: 1 } },
        select: { failedAttempts: true },
      });
      const addressNowLocked = pairCount.failedAttempts >= ACCOUNT_LOCKOUT_THRESHOLD;
      if (addressNowLocked) {
        await this.prisma.loginLock.update({
          where: { userId_ipKey: { userId: user.id, ipKey } },
          data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + ACCOUNT_LOCKOUT_MS) },
        });
      }
      const accountNowLocked = failedLoginAttempts >= ACCOUNT_LOCKOUT_ALL_ADDRESSES_THRESHOLD;
      const isNowLocked = accountNowLocked || addressNowLocked;
      if (accountNowLocked) {
        await this.prisma.user.update({
          where: { id: user.id },
          data: {
            failedLoginAttempts: 0,
            lockedUntil: new Date(Date.now() + ACCOUNT_LOCKOUT_MS),
          },
        });
      }

      if (isNowLocked) {
        await this.auditLogService.record({
          userId: user.id,
          action: "auth.account-locked",
          entityType: "User",
          entityId: user.id,
          changes: {
            reason: "Too many failed login attempts",
            scope: accountNowLocked ? "account" : "address",
            lockedUntilMs: ACCOUNT_LOCKOUT_MS,
          },
        });
      }

      await this.emitAdminLogin(user, false, meta, {
        reason: "wrong_password",
        failed_attempts: addressNowLocked ? ACCOUNT_LOCKOUT_THRESHOLD : pairCount.failedAttempts,
        now_locked: isNowLocked,
      });
      throw new UnauthorizedException("Invalid credentials");
    }

    if (pairLock) await this.prisma.loginLock.deleteMany({ where: { userId: user.id, ipKey } });
    const authenticatedUser =
      user.failedLoginAttempts > 0 || user.lockedUntil
        ? await this.prisma.user.update({
            where: { id: user.id },
            data: { failedLoginAttempts: 0, lockedUntil: null },
          })
        : user;

    const settings = await this.prisma.systemSettings?.findUnique({
      where: { id: "default" },
    });
    const enforceGlobally = authenticatedUser.role === "ADMIN" && (settings?.enforce2FAGlobally ?? false);

    if (Boolean(authenticatedUser.twoFactorEnabledAt)) {
      if (!isTwoFactorConfigured()) {
        throw new ServiceUnavailableException("Two-factor authentication is not configured");
      }

      const jti = crypto.randomUUID();
      const twoFactorToken = this.jwtService.sign(
        {
          sub: authenticatedUser.id,
          purpose: "2fa",
          jti,
        },
        { expiresIn: "5m" },
      );

      await this.emitAdminLogin(authenticatedUser, true, meta, {
        two_factor_pending: true,
        new_device:
          authenticatedUser.role === "ADMIN" && (await this.isNewDevice(authenticatedUser.id, meta?.userAgent)),
      });
      return {
        twoFactorRequired: true,
        twoFactorToken,
      };
    }

    const newDevice =
      authenticatedUser.role === "ADMIN" && (await this.isNewDevice(authenticatedUser.id, meta?.userAgent));
    const tokenPair = await this.issueTokenPair(authenticatedUser, this.prisma, {
      userAgent: meta?.userAgent,
      ip: meta?.ip,
    });
    await this.emitAdminLogin(authenticatedUser, true, meta, newDevice ? { new_device: true } : {});

    return {
      ...tokenPair,
      requires2FA: enforceGlobally,
      ...(enforceGlobally ? { requires2FASetup: true } : {}),
    };
  }

  /**
   * Rotates a refresh token: verifies it, revokes it, and issues a fresh pair.
   *
   * Implements refresh-token reuse detection: a refresh token is only ever
   * valid for a single rotation. If a token is presented that has already
   * been revoked (i.e. it was already rotated or explicitly logged out)
   * but has not yet expired, that is a strong signal the token was stolen
   * and used after the legitimate client already rotated past it. In that
   * case every refresh token for the user is revoked, forcing re-authentication
   * on all sessions/devices.
   */
  async refresh(refreshToken: string) {
    const tokenHash = this.hashToken(refreshToken);

    const storedToken = await this.prisma.refreshToken.findFirst({
      where: { tokenHash },
      include: { user: true },
    });

    if (!storedToken || storedToken.expiresAt <= new Date()) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    if (storedToken.user.deletedAt) {
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    if (storedToken.user.isBlocked || !storedToken.user.isActive) {
      throw new ForbiddenException("Your account has been blocked. Please contact customer support.");
    }

    if (storedToken.revokedAt !== null) {
      if (Date.now() - storedToken.revokedAt.getTime() < REFRESH_REUSE_GRACE_MS) {
        throw new UnauthorizedException("Invalid or expired refresh token");
      }
      // Reuse of an already-rotated/revoked token: treat as a possible
      // token theft and invalidate all of this user's sessions.
      await this.revokeAllUserSessionsAndLogReuse(storedToken.userId);
      throw new UnauthorizedException("Invalid or expired refresh token");
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const updated = await tx.refreshToken.updateMany({
          where: { id: storedToken.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });

        if (updated.count === 0) {
          throw new ConflictException("CONCURRENT_ROTATION");
        }

        return this.issueTokenPair(storedToken.user, tx, {
          sessionId: storedToken.sessionId ?? storedToken.id,
          userAgent: storedToken.userAgent,
          ip: storedToken.ip,
        });
      });
    } catch (error) {
      if (error instanceof ConflictException && error.message === "CONCURRENT_ROTATION") {
        // Two requests rotated the same token at the same instant: one wins, the other is
        // refused. Not treated as theft (see REFRESH_REUSE_GRACE_MS).
        throw new UnauthorizedException("Invalid or expired refresh token");
      }
      throw error;
    }
  }

  async logout(refreshToken: string) {
    await this.prisma.refreshToken.updateMany({
      where: {
        tokenHash: this.hashToken(refreshToken),
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });

    return { success: true };
  }

  async requestEmailVerification(userId: string) {
    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);

    let user;
    try {
      user = await this.prisma.user.update({
        where: { id: userId },
        data: {
          emailVerificationToken: this.hashToken(token),
          emailVerificationExpiresAt: expiresAt,
        },
      });
    } catch (error) {
      if (isPrismaErrorCode(error, "P2025")) {
        throw new NotFoundException("User not found");
      }
      throw error;
    }

    await this.emailService.sendEmailVerificationEmail(user.email, token);

    return {
      ...(isLocalOnlyEnvironment() ? { token } : {}),
      expiresAt,
      message: "Email verification token generated successfully.",
    };
  }

  async confirmEmailVerification(token: string) {
    const user = await this.prisma.user.findUnique({
      where: { emailVerificationToken: this.hashToken(token) },
    });

    if (!user) {
      throw new BadRequestException("Invalid email verification token");
    }

    if (!user.emailVerificationExpiresAt || user.emailVerificationExpiresAt <= new Date()) {
      throw new BadRequestException("Email verification token has expired");
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        emailVerifiedAt: new Date(),
        emailVerificationToken: null,
        emailVerificationExpiresAt: null,
      },
    });

    return { message: "Email verified successfully." };
  }

  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      throw new NotFoundException("User not found");
    }

    const currentPasswordIsValid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!currentPasswordIsValid) {
      throw new UnauthorizedException("Current password is incorrect");
    }

    assertPasswordFitsBcrypt(dto.newPassword);
    const newPasswordHash = await bcrypt.hash(dto.newPassword, 12);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash: newPasswordHash },
      });
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    await this.auditLogService.record({
      userId: user.id,
      action: "auth.password-change",
      entityType: "User",
      entityId: user.id,
      changes: {
        reason: "User changed their password via change-password endpoint",
      },
    });

    return { message: "Password changed successfully. Please log in again." };
  }

  /**
   * Periodic cleanup of the per-(account, address) login counters (P2-B-003 / P3-NEW-1): rows that are not
   * locked now and were last touched more than 24 hours ago carry no information any more. Active locks stay.
   */
  async purgeStaleLoginLocks(now = new Date()): Promise<{ deleted: number }> {
    const result = await this.prisma.loginLock.deleteMany({
      where: {
        updatedAt: { lt: new Date(now.getTime() - 24 * 60 * 60 * 1000) },
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
    });
    return { deleted: result.count };
  }

  /**
   * P2b-S2-13: refresh-token rows (with IP and user agent) were never deleted except on customer deletion.
   * A row that expired more than 7 days ago can no longer be used and carries only personal data.
   */
  async purgeExpiredRefreshTokens(now = new Date()): Promise<{ deleted: number }> {
    const result = await this.prisma.refreshToken.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000) } },
    });
    return { deleted: result.count };
  }

  async forgotPassword(email: string) {
    const startedAt = Date.now();
    try {
      return await this.forgotPasswordInner(email);
    } finally {
      await padToMinimum(startedAt);
    }
  }

  private async forgotPasswordInner(email: string) {
    const normalizedEmail = email.toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
    });

    // Always return the same generic message, regardless of whether the account exists,
    // to prevent user enumeration via response differences or timing.
    if (!user) {
      return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
    }

    // P2-B-003: a stranger calling this in a loop must not be able to invalidate the link the owner
    // was just sent, nor flood the inbox. A token issued within the cooldown is kept, and an account
    // gets a bounded number of reset e-mails per hour. The answer is the same generic one either way.
    const issuedAt = user.passwordResetExpiresAt ? user.passwordResetExpiresAt.getTime() - PASSWORD_RESET_TTL_MS : 0;
    if (user.passwordResetToken && issuedAt > Date.now() - PASSWORD_RESET_COOLDOWN_MS) {
      return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
    }
    const sentLastHour = await this.prisma.auditLog.count({
      where: {
        action: "auth.password-reset-requested",
        entityType: "User",
        entityId: user.id,
        createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) },
      },
    });
    if (sentLastHour >= PASSWORD_RESET_MAX_PER_HOUR) {
      return { message: GENERIC_FORGOT_PASSWORD_MESSAGE };
    }

    const token = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        passwordResetToken: this.hashToken(token),
        passwordResetExpiresAt: expiresAt,
      },
    });

    // Not awaited: waiting for the mail provider made a real account answer measurably slower
    // than an unknown e-mail, which reveals who has an account.
    void Promise.resolve()
      .then(() => this.emailService.sendPasswordResetEmail(user.email, token))
      .catch((error: unknown) =>
        this.logger.error(
          `Failed to send password reset e-mail for user ${user.id}`,
          error instanceof Error ? error.stack : String(error),
        ),
      );

    await this.auditLogService.record({
      userId: user.id,
      action: "auth.password-reset-requested",
      entityType: "User",
      entityId: user.id,
      changes: { reason: "Password reset token generated" },
    });

    return {
      message: GENERIC_FORGOT_PASSWORD_MESSAGE,
      ...(isLocalOnlyEnvironment() ? { token, expiresAt } : {}),
    };
  }

  async resetPassword(token: string, newPassword: string) {
    const user = await this.prisma.user.findUnique({
      where: { passwordResetToken: this.hashToken(token) },
    });

    if (!user) {
      throw new BadRequestException("Invalid password reset token");
    }

    if (!user.passwordResetExpiresAt || user.passwordResetExpiresAt <= new Date()) {
      throw new BadRequestException("Password reset token has expired");
    }

    assertPasswordFitsBcrypt(newPassword);
    const newPasswordHash = await bcrypt.hash(newPassword, 12);

    await this.prisma.$transaction(async (tx) => {
      // Consume the token atomically: two parallel requests with the same link can't both win.
      const consumed = await tx.user.updateMany({
        where: { id: user.id, passwordResetToken: this.hashToken(token) },
        data: {
          passwordHash: newPasswordHash,
          passwordResetToken: null,
          passwordResetExpiresAt: null,
          // the owner proved access to the mailbox: lift a brute-force lock
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      });
      if (consumed.count !== 1) {
        throw new BadRequestException("Invalid password reset token");
      }
      await tx.loginLock.deleteMany({ where: { userId: user.id } });
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    });

    await this.auditLogService.record({
      userId: user.id,
      action: "auth.password-reset",
      entityType: "User",
      entityId: user.id,
      changes: { reason: "Password reset via forgot-password token" },
    });

    return { message: "Password reset successfully. Please log in again." };
  }

  private async revokeAllUserSessionsAndLogReuse(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    await this.auditLogService.record({
      userId,
      action: "auth.refresh-token-reuse-detected",
      entityType: "User",
      entityId: userId,
      changes: {
        reason: "A revoked refresh token was reused; all sessions were revoked.",
      },
    });
  }

  async validateUser(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        roleRecord: {
          include: {
            permissions: {
              include: {
                permission: true,
              },
            },
          },
        },
      },
    });

    // RIV-REV-086: deletedAt is terminal; a deleted/anonymised account never authenticates, whatever its flags say.
    if (!user || !user.isActive || user.isBlocked || user.deletedAt) {
      return null;
    }

    const permissions = user.roleRecord?.permissions.map((rp) => rp.permission.key) ?? [];

    const safe = this.sanitizeUser(user);
    return {
      ...safe,
      roleName: user.roleRecord?.name,
      permissions,
    };
  }

  async me(userId: string) {
    const user = await this.validateUser(userId);

    if (!user) {
      throw new UnauthorizedException("User not found");
    }

    return user;
  }

  private ensureTwoFactorConfigured() {
    if (!isTwoFactorConfigured()) {
      throw new ServiceUnavailableException("Two-factor authentication is not configured");
    }
  }

  /**
   * P2-B-002: a recovery code is stored as an HMAC-SHA256 under a key derived from TWO_FACTOR_ENCRYPTION_KEY, so a leaked
   * database alone cannot be attacked offline. Codes issued before this change (10 hex characters, plain SHA-256) are
   * still accepted by findMatchingRecoveryCode until they are used or regenerated.
   */
  private hashRecoveryCode(code: string): string {
    const key = getTwoFactorEncryptionKey();
    if (!key) throw new ServiceUnavailableException("Two-factor authentication is not configured");
    const hmacKey = crypto.createHmac("sha256", key).update("rive:recovery-code:v1").digest();
    return crypto.createHmac("sha256", hmacKey).update(code).digest("hex");
  }

  private generateRecoveryCodes(): { plainText: string[]; hashes: string[] } {
    const plainText: string[] = [];
    const hashes: string[] = [];

    for (let i = 0; i < 10; i++) {
      // 10 random bytes = 80 bits (was 40 bits).
      const code = crypto.randomBytes(10).toString("hex").toUpperCase();
      plainText.push(code);
      hashes.push(this.hashRecoveryCode(code));
    }

    return { plainText, hashes };
  }

  private async findMatchingRecoveryCode(userId: string, inputCode: string) {
    const normalizedInput = inputCode.trim().toUpperCase();
    const candidates = [
      Buffer.from(this.hashRecoveryCode(normalizedInput), "hex"),
      // legacy: codes issued before P2-B-002 are plain SHA-256 of the 10-character code
      Buffer.from(crypto.createHash("sha256").update(normalizedInput).digest("hex"), "hex"),
    ];

    const recoveryCodes = await this.prisma.twoFactorRecoveryCode.findMany({
      where: { userId, usedAt: null },
    });

    for (const rc of recoveryCodes) {
      const stored = Buffer.from(rc.codeHash, "hex");
      if (candidates.some((c) => c.length === stored.length && crypto.timingSafeEqual(c, stored))) {
        return rc;
      }
    }

    return null;
  }

  /**
   * P2-B-001 / P2b-S2-9: one failure of a SECOND factor (a 2FA code, or the password/code pair asked again when
   * 2FA is disabled or its recovery codes are regenerated). The counter is atomic, is not reset by a correct
   * password, and reaching the threshold sets the real account lock.
   */
  private async recordSecondFactorFailure(userId: string, reason: string) {
    const counted = await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorFailedAttempts: { increment: 1 } },
      select: { twoFactorFailedAttempts: true },
    });
    if (counted.twoFactorFailedAttempts < ACCOUNT_LOCKOUT_THRESHOLD) return;
    await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorFailedAttempts: 0, lockedUntil: new Date(Date.now() + ACCOUNT_LOCKOUT_MS) },
    });
    await this.auditLogService.record({
      userId,
      action: "auth.account-locked",
      entityType: "User",
      entityId: userId,
      changes: { reason, lockedUntilMs: ACCOUNT_LOCKOUT_MS },
    });
  }

  /** The caller already holds a session (or a verified password step); a locked account may not try more second factors. */
  private assertNotLockedForSecondFactor(user: { lockedUntil: Date | null }) {
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new ForbiddenException("Too many failed attempts. Try again later.");
    }
  }

  /** P2b-S2-10: enrolling or enabling a second factor re-checks the current password. */
  private async assertCurrentPasswordForTwoFactor(user: { id: string; passwordHash: string }, password: unknown) {
    const valid = typeof password === "string" && (await bcrypt.compare(password, user.passwordHash));
    if (!valid) {
      await this.recordSecondFactorFailure(user.id, "Too many failed 2FA management attempts");
      throw new UnauthorizedException("Current password is incorrect");
    }
  }

  async setupTwoFactor(userId: string, dto: TwoFactorSetupDto) {
    this.ensureTwoFactorConfigured();

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (Boolean(user.twoFactorEnabledAt)) {
      throw new ConflictException("Two-factor authentication is already enabled");
    }

    this.assertNotLockedForSecondFactor(user);
    await this.assertCurrentPasswordForTwoFactor(user, dto?.password);

    const secret = generateTotpSecret();
    const otpauthUri = buildOtpauthUri(user.email, "RIVÉ", secret);

    const twoFactorSecretEnc = encryptTwoFactorSecret(secret);

    await this.prisma.user.update({
      where: { id: userId },
      data: { twoFactorSecretEnc },
    });

    return {
      secret,
      otpauthUri,
    };
  }

  async enableTwoFactor(userId: string, dto: TwoFactorEnableDto) {
    this.ensureTwoFactorConfigured();

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (user.twoFactorEnabledAt !== null) {
      throw new ConflictException("Two-factor authentication is already enabled");
    }

    if (!user.twoFactorSecretEnc) {
      throw new BadRequestException("Two-factor authentication setup has not been initiated");
    }

    this.assertNotLockedForSecondFactor(user);
    await this.assertCurrentPasswordForTwoFactor(user, dto.password);

    const secret = decryptTwoFactorSecret(user.twoFactorSecretEnc);
    const delta = checkTotpDelta(dto.code.trim(), secret);

    if (delta === null) {
      await this.recordSecondFactorFailure(userId, "Too many failed 2FA enrolment attempts");
      throw new BadRequestException("Invalid two-factor code");
    }

    const timeStep = Math.floor(Date.now() / 1000 / 30) + delta;

    if (user.twoFactorLastUsedStep !== null && timeStep <= user.twoFactorLastUsedStep) {
      throw new BadRequestException("Two-factor code has already been used");
    }

    const { plainText, hashes } = this.generateRecoveryCodes();

    await this.prisma.$transaction(async (tx) => {
      await tx.twoFactorRecoveryCode.deleteMany({
        where: { userId },
      });

      await tx.twoFactorRecoveryCode.createMany({
        data: hashes.map((codeHash) => ({
          userId,
          codeHash,
        })),
      });

      await tx.user.update({
        where: { id: userId },
        data: {
          twoFactorEnabledAt: new Date(),
          twoFactorLastUsedStep: timeStep,
        },
      });
    });

    await this.auditLogService.record({
      userId,
      action: "auth.2fa-enabled",
      entityType: "User",
      entityId: userId,
      changes: { reason: "Two-factor authentication enabled" },
    });

    return { recoveryCodes: plainText };
  }

  async disableTwoFactor(userId: string, dto: TwoFactorDisableDto) {
    this.ensureTwoFactorConfigured();

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (!user.twoFactorEnabledAt) {
      throw new BadRequestException("Two-factor authentication is not enabled");
    }

    this.assertNotLockedForSecondFactor(user);
    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) {
      await this.recordSecondFactorFailure(userId, "Too many failed 2FA management attempts");
      throw new UnauthorizedException("Current password is incorrect");
    }

    let codeValid = false;

    if (user.twoFactorSecretEnc) {
      try {
        const secret = decryptTwoFactorSecret(user.twoFactorSecretEnc);
        const delta = checkTotpDelta(dto.code.trim(), secret);
        if (delta !== null) {
          const timeStep = Math.floor(Date.now() / 1000 / 30) + delta;
          if (user.twoFactorLastUsedStep === null || timeStep > user.twoFactorLastUsedStep) {
            codeValid = true;
          }
        }
      } catch {
        codeValid = false;
      }
    }

    if (!codeValid) {
      const matchingRc = await this.findMatchingRecoveryCode(userId, dto.code);
      if (matchingRc) {
        codeValid = true;
      }
    }

    if (!codeValid) {
      await this.recordSecondFactorFailure(userId, "Too many failed 2FA management attempts");
      throw new UnauthorizedException("Invalid two-factor code");
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          twoFactorSecretEnc: null,
          twoFactorEnabledAt: null,
          twoFactorLastUsedStep: null,
          twoFactorFailedAttempts: 0,
        },
      });

      await tx.twoFactorRecoveryCode.deleteMany({
        where: { userId },
      });
    });

    await this.auditLogService.record({
      userId,
      action: "auth.2fa-disabled",
      entityType: "User",
      entityId: userId,
      changes: { reason: "Two-factor authentication disabled" },
    });

    return { message: "Two-factor authentication disabled successfully." };
  }

  async regenerateRecoveryCodes(userId: string, dto: TwoFactorDisableDto) {
    this.ensureTwoFactorConfigured();

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    if (user.twoFactorEnabledAt === null) {
      throw new BadRequestException("Two-factor authentication is not enabled");
    }

    this.assertNotLockedForSecondFactor(user);
    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) {
      await this.recordSecondFactorFailure(userId, "Too many failed 2FA management attempts");
      throw new UnauthorizedException("Current password is incorrect");
    }

    let codeValid = false;
    // What this request must claim atomically so the same code cannot be replayed (RIV-REV-067 / 017).
    let usedTimeStep: number | null = null;
    let matchedRecoveryCodeId: string | null = null;

    if (user.twoFactorSecretEnc) {
      try {
        const secret = decryptTwoFactorSecret(user.twoFactorSecretEnc);
        const delta = checkTotpDelta(dto.code.trim(), secret);
        if (delta !== null) {
          const timeStep = Math.floor(Date.now() / 1000 / 30) + delta;
          if (user.twoFactorLastUsedStep === null || timeStep > user.twoFactorLastUsedStep) {
            codeValid = true;
            usedTimeStep = timeStep;
          }
        }
      } catch {
        codeValid = false;
      }
    }

    if (!codeValid) {
      const matchingRc = await this.findMatchingRecoveryCode(userId, dto.code);
      if (matchingRc) {
        codeValid = true;
        matchedRecoveryCodeId = matchingRc.id;
      }
    }

    if (!codeValid) {
      await this.recordSecondFactorFailure(userId, "Too many failed 2FA management attempts");
      throw new UnauthorizedException("Invalid two-factor code");
    }

    const { plainText, hashes } = this.generateRecoveryCodes();

    await this.prisma.$transaction(async (tx) => {
      // Compare-and-set claims: a replayed TOTP step / an already used recovery code (or two regenerations racing
      // with the same code) loses here, the transaction rolls back and the old recovery codes stay untouched.
      if (usedTimeStep !== null) {
        const stepClaimed = await tx.user.updateMany({
          where: { id: userId, OR: [{ twoFactorLastUsedStep: null }, { twoFactorLastUsedStep: { lt: usedTimeStep } }] },
          data: { twoFactorLastUsedStep: usedTimeStep },
        });
        if (stepClaimed.count !== 1) throw new UnauthorizedException("Invalid two-factor code");
      }
      if (matchedRecoveryCodeId) {
        const consumed = await tx.twoFactorRecoveryCode.updateMany({
          where: { id: matchedRecoveryCodeId, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (consumed.count !== 1) throw new UnauthorizedException("Invalid two-factor code");
      }
      await tx.twoFactorRecoveryCode.deleteMany({
        where: { userId },
      });

      await tx.twoFactorRecoveryCode.createMany({
        data: hashes.map((codeHash) => ({
          userId,
          codeHash,
        })),
      });
    });

    await this.auditLogService.record({
      userId,
      action: "auth.2fa-recovery-codes-regenerated",
      entityType: "User",
      entityId: userId,
      changes: { reason: "Recovery codes regenerated" },
    });

    return { recoveryCodes: plainText };
  }

  async getTwoFactorStatus(userId: string) {
    this.ensureTwoFactorConfigured();

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException("User not found");
    }

    const recoveryCodesRemaining = await this.prisma.twoFactorRecoveryCode.count({
      where: { userId, usedAt: null },
    });

    const settings = await this.prisma.systemSettings?.findUnique({
      where: { id: "default" },
    });

    const enforced = user.role === "ADMIN" && (settings?.enforce2FAGlobally ?? false);

    return {
      enabled: Boolean(user.twoFactorEnabledAt),
      recoveryCodesRemaining,
      enforced,
    };
  }

  async verifyTwoFactorLogin(dto: TwoFactorVerifyDto, meta?: { ip?: string; userAgent?: string }) {
    this.ensureTwoFactorConfigured();

    let payload: { sub?: string; purpose?: string; jti?: string; exp?: number };
    try {
      payload = this.jwtService.verify(dto.twoFactorToken);
    } catch {
      throw new UnauthorizedException("Invalid or expired two-factor token");
    }

    // The challenge carries a jti and is single use (RIV-REV-017): a token without one is not accepted.
    if (payload.purpose !== "2fa" || !payload.sub || !payload.jti) {
      throw new UnauthorizedException("Invalid or expired two-factor token");
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
    });

    if (!user || !user.isActive || user.isBlocked) {
      throw new UnauthorizedException("Invalid credentials");
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      throw new ForbiddenException("Account locked due to too many failed login attempts. Try again later.");
    }

    let authenticated = false;
    let usedTimeStep: number | null = null;
    let matchedRecoveryCodeId: string | null = null;

    if (user.twoFactorSecretEnc) {
      try {
        const secret = decryptTwoFactorSecret(user.twoFactorSecretEnc);
        const delta = checkTotpDelta(dto.code.trim(), secret);

        if (delta !== null) {
          const timeStep = Math.floor(Date.now() / 1000 / 30) + delta;
          if (user.twoFactorLastUsedStep === null || timeStep > user.twoFactorLastUsedStep) {
            authenticated = true;
            usedTimeStep = timeStep;
          }
        }
      } catch {
        authenticated = false;
      }
    }

    if (!authenticated) {
      const matchingRc = await this.findMatchingRecoveryCode(user.id, dto.code);
      if (matchingRc) {
        authenticated = true;
        matchedRecoveryCodeId = matchingRc.id;
      }
    }

    if (!authenticated) {
      // P2-B-001: wrong second factors have their OWN counter, which a correct password never resets, and reaching
      // the threshold sets the real account lock (checked at the password step and above).
      await this.recordSecondFactorFailure(user.id, "Too many failed 2FA verification attempts");
      throw new UnauthorizedException("Invalid credentials");
    }

    // Everything that makes this login single-use is decided inside ONE transaction, and every guard is a
    // compare-and-set whose affected-row count is checked (RIV-REV-017). If any guard loses, the whole transaction is
    // rolled back and the login is refused, so two simultaneous requests with the same challenge / the same TOTP step /
    // the same recovery code can never both get a token pair.
    const replayRefused = () => new UnauthorizedException("Invalid or expired two-factor token");
    const jti = payload.jti;
    const challengeExpiresAt = payload.exp ? new Date(payload.exp * 1000) : new Date(Date.now() + 5 * 60 * 1000);
    await this.prisma.$transaction(async (tx) => {
      try {
        await tx.twoFactorChallengeUse.create({ data: { jti, userId: user.id, expiresAt: challengeExpiresAt } });
      } catch (error) {
        if (isPrismaErrorCode(error, "P2002")) throw replayRefused();
        throw error;
      }
      // Expired challenge ids can never be presented again (the JWT itself has expired): keep the table small.
      await tx.twoFactorChallengeUse.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 60_000) } } });

      if (usedTimeStep !== null) {
        const stepClaimed = await tx.user.updateMany({
          where: {
            id: user.id,
            OR: [{ twoFactorLastUsedStep: null }, { twoFactorLastUsedStep: { lt: usedTimeStep } }],
          },
          data: {
            twoFactorLastUsedStep: usedTimeStep,
            failedLoginAttempts: 0,
            twoFactorFailedAttempts: 0,
            lockedUntil: null,
          },
        });
        if (stepClaimed.count !== 1) throw new UnauthorizedException("Invalid credentials");
      } else {
        await tx.user.update({
          where: { id: user.id },
          data: { failedLoginAttempts: 0, twoFactorFailedAttempts: 0, lockedUntil: null },
        });
      }

      if (matchedRecoveryCodeId) {
        const consumed = await tx.twoFactorRecoveryCode.updateMany({
          where: { id: matchedRecoveryCodeId, usedAt: null },
          data: { usedAt: new Date() },
        });
        if (consumed.count !== 1) throw new UnauthorizedException("Invalid credentials");
      }
    });

    const tokenPair = await this.issueTokenPair(user, this.prisma, {
      userAgent: meta?.userAgent,
      ip: meta?.ip,
    });

    return {
      ...tokenPair,
      requires2FA: false,
    };
  }

  // ---- sessions (devices logged in to this account) ----

  /** True while the login session still has a usable refresh token (not signed out). */
  private enforceCache: { value: boolean; at: number } | null = null;

  /**
   * Whether "enforce 2FA for all admins" is on. Read on every admin request, so it is cached
   * for 10 seconds; switching it on or off takes effect within that time.
   */
  async isTwoFactorEnforced(): Promise<boolean> {
    const now = Date.now();
    if (this.enforceCache && now - this.enforceCache.at < 10_000) return this.enforceCache.value;
    const settings = await this.prisma.systemSettings?.findUnique({
      where: { id: "default" },
      select: { enforce2FAGlobally: true },
    });
    const value = settings?.enforce2FAGlobally ?? false;
    if (value && !isTwoFactorConfigured()) {
      // Still enforced (fail closed); a full_admin can switch it off via PUT settings/enforce-2fa.
      this.logger.error(
        "2FA is enforced but TWO_FACTOR_ENCRYPTION_KEY is missing or invalid: admins without 2FA cannot set it up",
      );
    }
    this.enforceCache = { value, at: now };
    return value;
  }

  async isSessionActive(userId: string, sessionId: string): Promise<boolean> {
    const token = await this.prisma.refreshToken.findFirst({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() }, OR: [{ sessionId }, { id: sessionId }] },
      select: { id: true },
    });
    return Boolean(token);
  }

  async listSessions(userId: string, currentSessionId?: string) {
    const tokens = await this.prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
      select: { id: true, sessionId: true, userAgent: true, ip: true, createdAt: true },
    });
    const sessions = new Map<
      string,
      { id: string; userAgent: string | null; ip: string | null; lastActiveAt: Date; current: boolean }
    >();
    for (const t of tokens) {
      const id = t.sessionId ?? t.id;
      if (sessions.has(id)) continue;
      sessions.set(id, {
        id,
        userAgent: t.userAgent,
        ip: t.ip,
        lastActiveAt: t.createdAt,
        current: Boolean(currentSessionId) && id === currentSessionId,
      });
    }
    return [...sessions.values()];
  }

  /** Signs one session out (its refresh tokens stop working; the access token expires within minutes). */
  async revokeSession(userId: string, sessionId: string) {
    const result = await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null, OR: [{ sessionId }, { id: sessionId, sessionId: null }] },
      data: { revokedAt: new Date() },
    });
    if (result.count > 0) {
      await this.auditLogService.record({
        userId,
        action: "auth.session-revoked",
        entityType: "User",
        entityId: userId,
        changes: { sessionId },
      });
    }
    return { revoked: result.count > 0 };
  }

  /** Signs out every other device. */
  async revokeOtherSessions(userId: string, currentSessionId?: string) {
    const result = await this.prisma.refreshToken.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(currentSessionId ? { OR: [{ sessionId: null }, { sessionId: { not: currentSessionId } }] } : {}),
      },
      data: { revokedAt: new Date() },
    });
    await this.auditLogService.record({
      userId,
      action: "auth.other-sessions-revoked",
      entityType: "User",
      entityId: userId,
      changes: { count: result.count },
    });
    return { revoked: result.count };
  }
}
