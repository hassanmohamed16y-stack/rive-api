import {
  Body,
  Controller,
  ForbiddenException,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { ApiExcludeEndpoint, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { timingSafeStringEqual } from "../common/utils/timing-safe-compare";
import { TelegramService } from "./telegram.service";

/** Telegram calls this with every message sent to the owner's bot. */
@ApiTags("telegram")
@Controller("api/v1/telegram")
export class TelegramWebhookController {
  private readonly logger = new Logger(TelegramWebhookController.name);

  constructor(private readonly telegram: TelegramService) {}

  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @Post("webhook")
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async webhook(@Body() update: unknown, @Headers("x-telegram-bot-api-secret-token") secret?: string) {
    if (!this.telegram.isEnabled()) return { ok: true };
    if (!timingSafeStringEqual(secret, this.telegram.webhookSecret())) {
      throw new UnauthorizedException();
    }
    // RIV-REV-046: the update is stored first. If that fails the request fails (5xx) and Telegram redelivers; once it is
    // stored the webhook is acknowledged even when the handler later fails, because the retry now lives in the inbox.
    const accepted = await this.telegram.acceptUpdate(update);
    if (accepted.stored && accepted.updateId !== null) {
      try {
        await this.telegram.processInbox(1, new Date(), accepted.updateId);
      } catch (error) {
        this.logger.warn(
          `Telegram update will be retried from the inbox: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return { ok: true };
  }
}

/** Nightly report, triggered by the GitHub Actions schedule. */
@ApiTags("internal")
@Controller("api/v1/internal/telegram")
export class InternalTelegramController {
  constructor(private readonly telegram: TelegramService) {}

  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post("daily-report")
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  dailyReport(@Headers("x-internal-cron-secret") headerSecret?: string) {
    const expected = process.env.INTERNAL_CRON_SECRET;
    if (!expected) throw new ForbiddenException("INTERNAL_CRON_SECRET is not configured");
    if (!timingSafeStringEqual(headerSecret, expected)) {
      throw new UnauthorizedException("Invalid internal cron secret");
    }
    return this.telegram.sendDailyReport();
  }
}
