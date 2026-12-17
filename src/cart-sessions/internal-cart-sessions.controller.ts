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
import { CartSessionsService } from "./cart-sessions.service";

/** Internal job (cron container, daily): deletes carts untouched for 30 days. Same shared secret as the other internal jobs; Caddy answers 404 from the internet. */
@ApiTags("internal")
@Controller("api/v1/internal/cart-sessions")
export class InternalCartSessionsController {
  constructor(private readonly carts: CartSessionsService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("purge")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Delete stale cart sessions (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async purge(@Headers("x-internal-cron-secret") secret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(secret, expected)) throw new UnauthorizedException("Invalid internal cron secret");
    return this.carts.purgeStaleCarts();
  }
}
