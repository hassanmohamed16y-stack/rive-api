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
import { GuestSessionsService } from "./guest-sessions.service";

/** Internal job (cron container, daily): deletes expired guest session entries. Same shared secret as the other internal jobs; Caddy answers 404 from the internet. */
@ApiTags("internal")
@Controller("api/v1/internal/guest-sessions")
export class InternalGuestSessionsController {
  constructor(private readonly sessions: GuestSessionsService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("purge")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Delete expired guest session entries (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async purge(@Headers("x-internal-cron-secret") secret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(secret, expected)) throw new UnauthorizedException("Invalid internal cron secret");
    return this.sessions.purgeExpired();
  }
}
