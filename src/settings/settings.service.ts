import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { AuditLogService } from "../audit-log/audit-log.service";
import { FULL_ADMIN_ROLE } from "../auth/privilege";
import { isTwoFactorConfigured } from "../auth/utils/two-factor-crypto.util";
import { PrismaService } from "../prisma/prisma.service";
import { UpdateAlertSettingsDto } from "./dto/update-alert-settings.dto";
import { UpdateSiteSettingsDto } from "./dto/update-site-settings.dto";

/**
 * The maintenance guard runs on every public request. Reading SiteSettings each time made it ~60% of
 * all database queries under load (PERF-01). A few seconds of staleness is harmless (a flip to or from
 * maintenance takes effect at once on this instance, because the write clears the cache) and keeps the
 * hot path off the database.
 */
export const MAINTENANCE_CACHE_TTL_MS = 3000;

/** Who is changing a setting (audit trail). `source` names a non-dashboard origin such as the owner's Telegram chat. */
export interface SettingsActor {
  userId?: string;
  source?: "dashboard" | "telegram";
}

/** JSON-safe copy of a settings value (Decimal -> number, Date -> ISO text). */
function plainValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (value && typeof value === "object") {
    if (value instanceof Date) return value.toISOString();
    if (typeof (value as { toNumber?: unknown }).toNumber === "function") {
      return (value as { toNumber: () => number }).toNumber();
    }
  }
  return value;
}

@Injectable()
export class SettingsService {
  private maintenanceCache: { value: boolean; expiresAt: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly auditLogService?: AuditLogService,
  ) {}

  async getSiteSettings() {
    let siteSettings = await this.prisma.siteSettings?.findUnique({
      where: { id: "default" },
    });

    if (!siteSettings) {
      siteSettings = await this.prisma.siteSettings.upsert({
        where: { id: "default" },
        update: {},
        create: {
          id: "default",
          storeName: "RIVÉ",
          isMaintenanceMode: false,
          minimumOrderAmount: 0,
          freeShippingThreshold: null,
          codEnabled: true,
          codFee: 0,
          codMaxAmount: null,
        },
      });
    }

    return siteSettings;
  }

  /**
   * P2b-S2-3: every site-settings write is audited with the old and the new value of each field that changed
   * (payment recipient numbers, COD, pixel id, maintenance mode...). None of these fields is a secret.
   */
  async updateSiteSettings(dto: UpdateSiteSettingsDto, actor: SettingsActor = {}) {
    const updateData: any = { ...dto };
    if (dto.brandStoryImageUrl !== undefined) {
      updateData.brandStoryImageUrl = dto.brandStoryImageUrl.trim() || null;
    }
    if (dto.minimumOrderAmount !== undefined) {
      updateData.minimumOrderAmount = dto.minimumOrderAmount;
    }
    if (dto.instapayAddress !== undefined) {
      updateData.instapayAddress = dto.instapayAddress.trim() || null;
    }
    if (dto.vodafoneCashNumber !== undefined) {
      updateData.vodafoneCashNumber = dto.vodafoneCashNumber.trim() || null;
    }
    if (dto.metaPixelId !== undefined) {
      updateData.metaPixelId = dto.metaPixelId.trim() || null;
    }
    // A transfer method can only be switched on together with where to send the money.
    const current = (await this.prisma.siteSettings.findUnique?.({ where: { id: "default" } })) ?? null;
    const instapayOn = dto.instapayEnabled ?? current?.instapayEnabled ?? false;
    const instapayTo = updateData.instapayAddress !== undefined ? updateData.instapayAddress : current?.instapayAddress;
    if (instapayOn && !instapayTo) {
      throw new BadRequestException("Add the InstaPay address before turning InstaPay on");
    }
    const walletOn = dto.vodafoneCashEnabled ?? current?.vodafoneCashEnabled ?? false;
    const walletTo =
      updateData.vodafoneCashNumber !== undefined ? updateData.vodafoneCashNumber : current?.vodafoneCashNumber;
    if (walletOn && !walletTo) {
      throw new BadRequestException("Add the Vodafone Cash number before turning Vodafone Cash on");
    }

    this.maintenanceCache = null;
    const updated = await this.prisma.siteSettings.upsert({
      where: { id: "default" },
      update: updateData,
      create: {
        id: "default",
        storeName: dto.storeName ?? "RIVÉ",
        logoUrl: dto.logoUrl,
        brandStoryImageUrl: dto.brandStoryImageUrl?.trim() || null,
        phone: dto.phone,
        email: dto.email,
        address: dto.address,
        facebookUrl: dto.facebookUrl,
        instagramUrl: dto.instagramUrl,
        whatsappNumber: dto.whatsappNumber,
        tiktokUrl: dto.tiktokUrl,
        isMaintenanceMode: dto.isMaintenanceMode ?? false,
        minimumOrderAmount: dto.minimumOrderAmount ?? 0,
        freeShippingThreshold: dto.freeShippingThreshold ?? null,
        businessHours: dto.businessHours,
        codEnabled: dto.codEnabled ?? true,
        codFee: dto.codFee ?? 0,
        codMaxAmount: dto.codMaxAmount ?? null,
      },
    });

    this.maintenanceCache = null;
    if (dto.isMaintenanceMode !== undefined && this.prisma.systemSettings) {
      await this.prisma.systemSettings.upsert({
        where: { id: "default" },
        update: { maintenanceMode: dto.isMaintenanceMode },
        create: { id: "default", maintenanceMode: dto.isMaintenanceMode },
      });
    }

    await this.auditChanges("settings.site-updated", "SiteSettings", current, updated, Object.keys(dto), actor);
    return updated;
  }

  /** Records `{ field: { from, to } }` for the fields that really changed; nothing is written when nothing changed. */
  private async auditChanges(
    action: string,
    entityType: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
    fields: readonly string[],
    actor: SettingsActor,
  ) {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const field of fields) {
      const from = plainValue(before?.[field]);
      const to = plainValue(after[field]);
      if (JSON.stringify(from) !== JSON.stringify(to)) changes[field] = { from, to };
    }
    if (Object.keys(changes).length === 0) return;
    await this.auditLogService?.record({
      userId: actor.userId,
      action,
      entityType,
      entityId: "default",
      changes: { ...changes, ...(actor.source ? { _source: actor.source } : {}) },
    });
  }

  async getSettings() {
    const siteSettings = await this.getSiteSettings();
    const systemSettings = await this.prisma.systemSettings?.findUnique({
      where: { id: "default" },
    });

    return {
      maintenanceMode: siteSettings.isMaintenanceMode || (systemSettings?.maintenanceMode ?? false),
      enforce2FAGlobally: systemSettings?.enforce2FAGlobally ?? false,
    };
  }

  async getMaintenanceMode() {
    const now = Date.now();
    if (this.maintenanceCache && this.maintenanceCache.expiresAt > now) {
      return { maintenanceMode: this.maintenanceCache.value };
    }
    const siteSettings = await this.getSiteSettings();
    // Cached only after a successful read: a database error never turns into a cached answer.
    this.maintenanceCache = {
      value: siteSettings.isMaintenanceMode,
      expiresAt: now + MAINTENANCE_CACHE_TTL_MS,
    };
    return { maintenanceMode: siteSettings.isMaintenanceMode };
  }

  async setMaintenanceMode(maintenanceMode: boolean, actor: SettingsActor = {}) {
    await this.updateSiteSettings({ isMaintenanceMode: maintenanceMode }, actor);
    if (this.prisma.systemSettings) {
      await this.prisma.systemSettings.upsert({
        where: { id: "default" },
        update: { maintenanceMode },
        create: { id: "default", maintenanceMode },
      });
    }
    return { maintenanceMode };
  }

  async getEnforce2FA() {
    const systemSettings = await this.prisma.systemSettings?.findUnique({
      where: { id: "default" },
    });
    return {
      enforce2FAGlobally: systemSettings?.enforce2FAGlobally ?? false,
      // false = the server has no valid TWO_FACTOR_ENCRYPTION_KEY, so nobody can set up 2FA
      twoFactorConfigured: isTwoFactorConfigured(),
    };
  }

  async setEnforce2FA(enforce2FAGlobally: boolean, actorUserId?: string, actorRoleName?: string) {
    // P2b-S2-8: weakening a security control needs more than `settings.edit`: only a Full Admin may switch enforcement off.
    // (The emergency path calls this without a role: it has its own checks and is full_admin only by route.)
    if (!enforce2FAGlobally && actorRoleName !== undefined && actorRoleName !== FULL_ADMIN_ROLE) {
      await this.auditLogService?.record({
        userId: actorUserId,
        action: "settings.enforce-2fa-disable-rejected",
        entityType: "SystemSettings",
        entityId: "default",
        changes: { reason: "full_admin_required", roleName: actorRoleName },
      });
      throw new ForbiddenException("Only a Full Admin can switch global two-factor enforcement off");
    }
    if (enforce2FAGlobally && !isTwoFactorConfigured()) {
      // Enforcing 2FA that nobody can set up would lock every admin without 2FA out.
      throw new ServiceUnavailableException(
        "Cannot enforce 2FA: TWO_FACTOR_ENCRYPTION_KEY is missing or invalid on the server",
      );
    }
    const updated = await this.prisma.systemSettings.upsert({
      where: { id: "default" },
      update: { enforce2FAGlobally },
      create: { id: "default", enforce2FAGlobally },
    });

    await this.auditLogService?.record({
      userId: actorUserId,
      action: "settings.enforce-2fa-updated",
      entityType: "SystemSettings",
      entityId: "default",
      changes: { enforce2FAGlobally: updated.enforce2FAGlobally },
    });
    return { enforce2FAGlobally: updated.enforce2FAGlobally };
  }

  /**
   * RV-01. Called only for a full_admin who has not set up 2FA while enforcement is on (the
   * recovery route). Switching enforcement OFF is allowed only while TWO_FACTOR_ENCRYPTION_KEY is
   * missing or invalid, i.e. while nobody can complete 2FA setup. With a valid key the admin must
   * set up 2FA first. Every attempt is audited.
   */
  async emergencyDisableEnforce2FA(requested: boolean, actorUserId?: string) {
    const keyConfigured = isTwoFactorConfigured();
    if (requested !== false || keyConfigured) {
      await this.auditLogService?.record({
        userId: actorUserId,
        action: "settings.enforce-2fa-emergency-rejected",
        entityType: "SystemSettings",
        entityId: "default",
        changes: { requested, reason: keyConfigured ? "two_factor_configured" : "only_disable_allowed" },
      });
      throw new ForbiddenException(
        keyConfigured
          ? "Two-factor authentication setup is required"
          : "Set up two-factor authentication first; only switching enforcement off is allowed now",
      );
    }
    const result = await this.setEnforce2FA(false, actorUserId);
    await this.auditLogService?.record({
      userId: actorUserId,
      action: "settings.enforce-2fa-emergency-disabled",
      entityType: "SystemSettings",
      entityId: "default",
      changes: { enforce2FAGlobally: false, reason: "two_factor_not_configured" },
    });
    return result;
  }

  async getAlertSettings() {
    let alertSettings = await this.prisma.alertSettings?.findUnique({
      where: { id: "default" },
    });

    if (!alertSettings) {
      alertSettings = await this.prisma.alertSettings.upsert({
        where: { id: "default" },
        update: {},
        create: {
          id: "default",
          lowStockThreshold: 5,
          alertEmails: [],
          newOrderAlertsEnabled: true,
          lowStockAlertsEnabled: true,
          failedPaymentAlertsEnabled: true,
        },
      });
    }

    return alertSettings;
  }

  async updateAlertSettings(dto: UpdateAlertSettingsDto, actor: SettingsActor = {}) {
    const current = await this.getAlertSettings();
    const updated = await this.prisma.alertSettings.upsert({
      where: { id: "default" },
      update: {
        ...(dto.lowStockThreshold !== undefined && { lowStockThreshold: dto.lowStockThreshold }),
        ...(dto.alertEmails !== undefined && { alertEmails: dto.alertEmails }),
        ...(dto.newOrderAlertsEnabled !== undefined && { newOrderAlertsEnabled: dto.newOrderAlertsEnabled }),
        ...(dto.lowStockAlertsEnabled !== undefined && { lowStockAlertsEnabled: dto.lowStockAlertsEnabled }),
        ...(dto.failedPaymentAlertsEnabled !== undefined && {
          failedPaymentAlertsEnabled: dto.failedPaymentAlertsEnabled,
        }),
        ...(dto.pendingReminderMinutes !== undefined && { pendingReminderMinutes: dto.pendingReminderMinutes }),
        ...(dto.dailySalesTarget !== undefined && { dailySalesTarget: dto.dailySalesTarget }),
        ...(dto.lowProfitPercent !== undefined && { lowProfitPercent: dto.lowProfitPercent }),
      },
      create: {
        id: "default",
        lowStockThreshold: dto.lowStockThreshold ?? current.lowStockThreshold,
        alertEmails: dto.alertEmails ?? current.alertEmails,
        newOrderAlertsEnabled: dto.newOrderAlertsEnabled ?? current.newOrderAlertsEnabled,
        lowStockAlertsEnabled: dto.lowStockAlertsEnabled ?? current.lowStockAlertsEnabled,
        failedPaymentAlertsEnabled: dto.failedPaymentAlertsEnabled ?? current.failedPaymentAlertsEnabled,
        pendingReminderMinutes: dto.pendingReminderMinutes ?? current.pendingReminderMinutes,
        dailySalesTarget: dto.dailySalesTarget !== undefined ? dto.dailySalesTarget : current.dailySalesTarget,
        lowProfitPercent: dto.lowProfitPercent !== undefined ? dto.lowProfitPercent : current.lowProfitPercent,
      },
    });

    await this.auditChanges(
      "settings.alerts-updated",
      "AlertSettings",
      current as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      Object.keys(dto),
      actor,
    );
    return updated;
  }
}
