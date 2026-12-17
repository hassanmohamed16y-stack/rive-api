import {
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { AuthService } from "./auth.service";

/** Internal job (cron container, daily): clears stale login counters. Same shared secret as the other internal jobs; Caddy answers 404 from the internet. */
@ApiTags("internal")
@Controller("api/v1/internal/auth")
export class InternalAuthController {
  constructor(private readonly auth: AuthService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("cleanup-login-locks")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Delete stale login counters (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async cleanupLoginLocks(@Headers("x-internal-cron-secret") secret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(secret, expected)) throw new UnauthorizedException("Invalid internal cron secret");
    return this.auth.purgeStaleLoginLocks();
  }

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("cleanup-refresh-tokens")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Delete long-expired refresh tokens (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async cleanupRefreshTokens(@Headers("x-internal-cron-secret") secret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(secret, expected)) throw new UnauthorizedException("Invalid internal cron secret");
    return this.auth.purgeExpiredRefreshTokens();
  }
}
