import { getAdminThrottleLimit } from "../common/utils/throttling";
import { Throttle } from "@nestjs/throttler";
import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { PermissionsGuard } from "../auth/permissions.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { EmailService } from "../email/email.service";
import { SettingsService } from "../settings/settings.service";
import { TestAlertDto } from "./dto/test-alert.dto";
import { TestWhatsAppDto } from "./dto/test-whatsapp.dto";
import { WhatsAppService } from "./whatsapp.service";

@ApiTags("admin notifications")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller(["api/admin/notifications", "api/v1/admin/notifications"])
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminNotificationsController {
  constructor(
    private readonly whatsAppService: WhatsAppService,
    private readonly emailService: EmailService,
    private readonly settingsService: SettingsService,
  ) {}

  // P2b-S3-013: an arbitrary number can be messaged, so only a handful of tests per hour and only the fixed text.
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @RequirePermission("settings.edit")
  @Post("whatsapp/test")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send a test WhatsApp message using Meta Cloud API (Admin)" })
  @ApiResponse({ status: 200, description: "Test message processed successfully." })
  @ApiResponse({ status: 400, description: "Credentials missing or Meta API error." })
  async testWhatsApp(@Body() dto: TestWhatsAppDto) {
    // dto.message is accepted for API compatibility but never sent: the shop number only sends the fixed test text.
    return this.whatsAppService.sendTestMessage(dto.recipientPhoneNumber);
  }

  @RequirePermission("settings.edit")
  @Post("test-alert")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Send a test alert email (Admin)" })
  @ApiResponse({ status: 200, description: "Test alert email sent successfully." })
  async testAlert(@Body() dto: TestAlertDto) {
    // P2b-S3-013: the shop sender only writes to the recipients configured in the alert settings (no free-form
    // address, no hard-coded fallback).
    const configured = ((await this.settingsService.getAlertSettings()).alertEmails ?? []).map((e: string) =>
      e.trim().toLowerCase(),
    );
    if (configured.length === 0) {
      throw new BadRequestException("No alert e-mail is configured. Add one in the alert settings first.");
    }
    const requested = dto.email?.trim().toLowerCase();
    if (requested && !configured.includes(requested)) {
      throw new BadRequestException("The test alert can only be sent to an e-mail configured in the alert settings.");
    }
    const targetEmail = requested || configured[0];

    await this.emailService.sendEmail({
      to: targetEmail,
      subject: "RIVÉ System Test Alert",
      html: "<p>This is a test notification alert from the <strong>RIVÉ Admin System</strong>.</p>",
      text: "This is a test notification alert from the RIVÉ Admin System.",
    });

    return {
      success: true,
      message: "Test alert email sent successfully.",
      sentTo: targetEmail,
    };
  }
}
