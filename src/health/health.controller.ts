import { Controller, Get, Optional, ServiceUnavailableException, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { SkipThrottle, Throttle } from "@nestjs/throttler";
import { v2 as cloudinary } from "cloudinary";
import { FullAdminGuard } from "../auth/full-admin.guard";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { PrismaService } from "../prisma/prisma.service";
import { AlertService } from "./alert.service";

const BACKUP_CHECK_TIMEOUT_MS = 5000;
/** Per-provider budget and the overall ceiling for the detailed health route (RIV-REV-060). */
export const PROVIDER_CHECK_TIMEOUT_MS = 5000;
export const OVERALL_HEALTH_DEADLINE_MS = 12000;

/** Resolves with `fallback()` if `work` does not settle within `ms`; never rejects. */
async function withDeadline<T>(work: Promise<T>, ms: number, fallback: () => T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback()), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.catch(() => fallback()), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type HealthStatus = "healthy" | "unhealthy" | "unknown";

export interface IntegrationHealth {
  name: string;
  status: HealthStatus;
  message: string;
  lastCheckedAt: string;
}

const NEON_MANUAL_VERIFICATION = {
  dashboardUrl: "https://console.neon.tech",
  steps: [
    "1. Log in to the Neon Management Console (https://console.neon.tech).",
    "2. Select your project and navigate to the 'Branches' or 'Restore' tab.",
    "3. Review continuous Point-in-Time Recovery (PITR) points or create a restore branch.",
    "4. For long-term offsite backups, execute './scripts/backup-db.sh' on the server.",
  ],
};

const SERVER_MANUAL_VERIFICATION = {
  dashboardUrl: "",
  steps: [
    "1. On the server, confirm the scheduled backup ran and its latest file exists (see docs/BACKUP.md).",
    "2. Run './scripts/backup-verify.sh' to check that the newest backup can be read.",
    "3. Run './scripts/restore-drill.sh' to restore it into a scratch database and compare the data.",
    "4. Confirm an offsite copy exists with './scripts/check-offsite-backup.sh'.",
  ],
};

const usesNeon = (): boolean => Boolean(process.env.NEON_API_KEY && process.env.NEON_PROJECT_ID);

export interface BackupHealthInfo {
  /**
   * "verified" ONLY when the Neon API itself confirmed a non-zero point-in-time-recovery history
   * retention for this project. "configured" = credentials are present but the check failed.
   * "manual_verification_required" = nothing could be checked automatically. Provider-side
   * guarantees that are merely documented are never reported as verified (RIV-REV-059).
   */
  status: "verified" | "configured" | "manual_verification_required";
  lastBackupAt: string | null;
  provider: string;
  /** true only when verified via the provider API; null = unknown (NOT "false"). */
  pitrEnabled: boolean | null;
  verified: boolean;
  verificationSource: "neon_api" | null;
  verifiedAt: string | null;
  retentionSeconds: number | null;
  message: string;
  manualVerification: {
    dashboardUrl: string;
    steps: string[];
  };
}

export interface DetailedHealthResponse {
  status: "healthy" | "unhealthy";
  services: {
    database: IntegrationHealth;
    cloudinary: IntegrationHealth;
    paymob: IntegrationHealth;
  };
  backup: BackupHealthInfo;
  timestamp: string;
}

@ApiTags("health")
@Controller()
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly alertService?: AlertService,
  ) {}

  /**
   * Public liveness probe for external uptime monitors (UptimeRobot etc.).
   * Does NOT touch the database on purpose: a monitor polling every few minutes would keep the
   * Neon compute awake 24/7 and burn the free-tier quota. Returns no details.
   */
  @Get(["health/live", "api/v1/health/live"])
  @SkipThrottle()
  @ApiOperation({ summary: "Public liveness probe (process is up; no database access, no details)" })
  @ApiResponse({ status: 200, description: "The API process is running." })
  live(): { status: "ok" } {
    return { status: "ok" };
  }

  /**
   * Public readiness probe: checks the database is reachable. Returns only ok/unavailable, no
   * error text. Use sparingly (it wakes the database), e.g. from a deploy script, not a 1-min monitor.
   */
  @Get(["health/ready", "api/v1/health/ready"])
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @ApiOperation({ summary: "Public readiness probe (database reachable; no details)" })
  @ApiResponse({ status: 200, description: "API and database are reachable." })
  @ApiResponse({ status: 503, description: "Database is not reachable." })
  async ready(): Promise<{ status: "ok" }> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      throw new ServiceUnavailableException({ status: "unavailable" });
    }
    return { status: "ok" };
  }

  @Get(["health", "api/v1/health", "api/v1/health/detailed"])
  @UseGuards(JwtAuthGuard, FullAdminGuard)
  @SkipThrottle()
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Check detailed health status of application and individual integrations (full_admin only)",
  })
  @ApiResponse({
    status: 200,
    description:
      "Returns independent health status for database, Cloudinary, Paymob, and database backup verification.",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden - Requires full_admin role" })
  async check(): Promise<DetailedHealthResponse> {
    // Providers run in parallel, each with its own deadline, so one hung provider can neither
    // block the others nor hold the request open past OVERALL_HEALTH_DEADLINE_MS.
    const timedOut = (name: string): IntegrationHealth => ({
      name,
      status: "unhealthy",
      message: `${name} health check timed out after ${PROVIDER_CHECK_TIMEOUT_MS}ms.`,
      lastCheckedAt: new Date().toISOString(),
    });
    const guard = <T>(work: Promise<T>, fb: () => T) =>
      withDeadline(withDeadline(work, PROVIDER_CHECK_TIMEOUT_MS, fb), OVERALL_HEALTH_DEADLINE_MS, fb);
    const [databaseHealth, cloudinaryHealth, paymobHealth, backupHealth] = await Promise.all([
      guard(this.checkDatabase(), () => timedOut("Database")),
      guard(this.checkCloudinary(), () => timedOut("Cloudinary")),
      guard(this.checkPaymob(), () => timedOut("Paymob")),
      guard(this.checkBackup(), () => this.unverifiedBackup("Backup check timed out. Backups are NOT verified.")),
    ]);

    const allHealthy =
      databaseHealth.status === "healthy" && cloudinaryHealth.status === "healthy" && paymobHealth.status === "healthy";

    return {
      status: allHealthy ? "healthy" : "unhealthy",
      services: {
        database: databaseHealth,
        cloudinary: cloudinaryHealth,
        paymob: paymobHealth,
      },
      backup: backupHealth,
      timestamp: new Date().toISOString(),
    };
  }

  @Get("api/v1/health/backup")
  @UseGuards(JwtAuthGuard, FullAdminGuard)
  @SkipThrottle()
  @ApiBearerAuth()
  @ApiOperation({
    summary: "Get database backup status and verification guidance (full_admin only)",
  })
  @ApiResponse({
    status: 200,
    description: "Returns database backup status or manual verification instructions.",
  })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden - Requires full_admin role" })
  async checkBackupEndpoint(): Promise<BackupHealthInfo> {
    return this.checkBackup();
  }

  private async checkDatabase(): Promise<IntegrationHealth> {
    const now = new Date().toISOString();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return {
        name: "Database",
        status: "healthy",
        message: "Database query SELECT 1 executed successfully.",
        lastCheckedAt: now,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Database connection failed";
      if (this.alertService) {
        void this.alertService.sendAlert(
          "DATABASE_FAILURE",
          "Database Health Check Failure",
          `Health check failed to query database:\n${msg}`,
        );
      }
      return {
        name: "Database",
        status: "unhealthy",
        message: `Database connection failed: ${msg}`,
        lastCheckedAt: now,
      };
    }
  }

  private async checkCloudinary(): Promise<IntegrationHealth> {
    const now = new Date().toISOString();
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
      return {
        name: "Cloudinary",
        status: "unhealthy",
        message:
          "Cloudinary environment variables (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are missing or incomplete.",
        lastCheckedAt: now,
      };
    }

    try {
      cloudinary.config({
        cloud_name: cloudName,
        api_key: apiKey,
        api_secret: apiSecret,
        secure: true,
      });

      const res = await cloudinary.api.ping();
      if (res?.status === "ok") {
        return {
          name: "Cloudinary",
          status: "healthy",
          message: "Cloudinary API ping succeeded.",
          lastCheckedAt: now,
        };
      }

      return {
        name: "Cloudinary",
        status: "unhealthy",
        message: `Cloudinary API returned unexpected response: ${JSON.stringify(res)}`,
        lastCheckedAt: now,
      };
    } catch (error: any) {
      const errMsg = error?.error?.message || error?.message || "Failed to communicate with Cloudinary API";
      return {
        name: "Cloudinary",
        status: "unhealthy",
        message: `Cloudinary API check failed: ${errMsg}`,
        lastCheckedAt: now,
      };
    }
  }

  private async checkPaymob(): Promise<IntegrationHealth> {
    const now = new Date().toISOString();
    const apiKey = process.env.PAYMOB_API_KEY;
    const hmacSecret = process.env.PAYMOB_HMAC_SECRET;
    const integrationId = process.env.PAYMOB_INTEGRATION_ID_CARD;

    if (!apiKey || !hmacSecret || !integrationId) {
      return {
        name: "Paymob",
        status: "unhealthy",
        message:
          "Paymob environment variables (PAYMOB_API_KEY, PAYMOB_HMAC_SECRET, PAYMOB_INTEGRATION_ID_CARD) are missing or incomplete.",
        lastCheckedAt: now,
      };
    }

    try {
      const response = await fetch("https://accept.paymob.com/api/auth/tokens", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ api_key: apiKey }),
        signal: AbortSignal.timeout(PROVIDER_CHECK_TIMEOUT_MS),
      });

      if (response.ok) {
        const data = (await response.json()) as { token?: string };
        if (data?.token) {
          return {
            name: "Paymob",
            status: "healthy",
            message: "Paymob API authentication token generated successfully.",
            lastCheckedAt: now,
          };
        }
      }

      const errData = await response.json().catch(() => null);
      const detail = errData?.detail || errData?.message || `HTTP ${response.status} ${response.statusText}`;

      return {
        name: "Paymob",
        status: "unhealthy",
        message: `Paymob API check failed: ${detail}`,
        lastCheckedAt: now,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Network error";
      return {
        name: "Paymob",
        status: "unhealthy",
        message: `Paymob API request failed: ${msg}`,
        lastCheckedAt: now,
      };
    }
  }

  private async checkBackup(): Promise<BackupHealthInfo> {
    const neonApiKey = process.env.NEON_API_KEY;
    const neonProjectId = process.env.NEON_PROJECT_ID;

    const unverified = (status: "configured" | "manual_verification_required", message: string): BackupHealthInfo =>
      this.unverifiedBackup(message, status);

    if (!neonApiKey || !neonProjectId) {
      return unverified(
        "manual_verification_required",
        "Backups/PITR could NOT be verified automatically (no provider API credentials are configured). Check the backup files on the server and run a restore drill; do not assume backups exist.",
      );
    }

    try {
      const res = await fetch(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(neonProjectId)}`, {
        headers: {
          Authorization: `Bearer ${neonApiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(BACKUP_CHECK_TIMEOUT_MS),
      });
      if (!res.ok) {
        return unverified(
          "configured",
          `Neon API credentials are configured but the project check failed (HTTP ${res.status}). Backups are NOT verified.`,
        );
      }
      const data = (await res.json()) as {
        project?: { history_retention_seconds?: number };
      };
      const retention = data?.project?.history_retention_seconds;
      if (typeof retention === "number" && retention > 0) {
        return {
          status: "verified",
          // The API gives retention, not a backup timestamp; do not invent one.
          lastBackupAt: null,
          provider: "Neon PostgreSQL",
          pitrEnabled: true,
          verified: true,
          verificationSource: "neon_api",
          verifiedAt: new Date().toISOString(),
          retentionSeconds: retention,
          message: `Neon API reports point-in-time-recovery history retention of ${retention}s. This does not prove a restore works; run a restore drill.`,
          manualVerification: NEON_MANUAL_VERIFICATION,
        };
      }
      return unverified(
        "configured",
        "Neon API responded but did not report a positive PITR history retention. Backups are NOT verified.",
      );
    } catch {
      return unverified(
        "configured",
        "Neon API credentials are configured but the check failed or timed out. Backups are NOT verified.",
      );
    }
  }

  private unverifiedBackup(
    message: string,
    status: "configured" | "manual_verification_required" = "configured",
  ): BackupHealthInfo {
    return {
      status,
      lastBackupAt: null,
      provider: usesNeon() ? "Neon PostgreSQL" : "PostgreSQL",
      pitrEnabled: null,
      verified: false,
      verificationSource: null,
      verifiedAt: null,
      retentionSeconds: null,
      message,
      manualVerification: usesNeon() ? NEON_MANUAL_VERIFICATION : SERVER_MANUAL_VERIFICATION,
    };
  }
}
