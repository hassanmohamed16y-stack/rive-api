import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from "@nestjs/common";
import { SkipThrottle, Throttle } from "@nestjs/throttler";
import { ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { MetaService } from "./meta.service";
import { MetaSignatureGuard } from "../common/guards/meta-signature.guard";

@ApiTags("meta")
@Controller("api/v1/integrations/meta")
export class MetaController {
  constructor(private readonly metaService: MetaService) {}

  // P2b-S2-15: the verify handshake runs a few times when the webhook is set up; 20/min per IP stops token guessing.
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @Get("webhook")
  @ApiOperation({ summary: "Verify Meta (Facebook/Instagram) webhook challenge" })
  verifyWebhook(
    @Query("hub.mode") mode?: string,
    @Query("hub.verify_token") token?: string,
    @Query("hub.challenge") challenge?: string,
  ) {
    return this.metaService.verifyWebhookChallenge(mode, token, challenge);
  }

  @SkipThrottle()
  @Post("webhook")
  @UseGuards(MetaSignatureGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Receive Meta (Facebook/Instagram) webhook events" })
  @ApiResponse({ status: 200, description: "Webhook event received" })
  async handleWebhook(@Body() payload: any) {
    return this.metaService.handleWebhookPayload(payload);
  }
}
