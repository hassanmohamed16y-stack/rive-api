import {
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { MetaCapiService } from "./meta-capi.service";

/** Internal endpoint for the external scheduler (same secret and pattern as expire-reservations). Call it every minute or two. */
@ApiTags("internal")
@Controller("api/v1/internal")
export class MetaCapiController {
  private readonly logger = new Logger(MetaCapiController.name);

  constructor(private readonly capi: MetaCapiService) {}

  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post("meta-capi-sweep")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send pending Meta Purchase events (internal cron only)" })
  @ApiHeader({ name: "x-internal-cron-secret", required: true })
  async sweep(@Headers("x-internal-cron-secret") provided?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(provided, expected)) {
      this.logger.warn("Rejected meta-capi-sweep call: invalid internal cron secret");
      throw new UnauthorizedException("Invalid internal cron secret");
    }
    return this.capi.sweep();
  }
}
