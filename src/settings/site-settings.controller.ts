import { PublicCache } from "../common/cache/public-cache";
import { Body, Controller, Get, Patch, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { getPublicReadThrottleLimit } from "../common/utils/throttling";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { PermissionsGuard } from "../auth/permissions.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { isCardPaymentAvailable, isCardPaymentsGateOpen } from "../payment/card-payments-gate";
import { SettingsService } from "./settings.service";
import { UpdateSiteSettingsDto } from "./dto/update-site-settings.dto";

/**
 * The only SiteSettings fields the public endpoint returns. A field added to the model later is
 * NOT public until it is added here on purpose (and to the test that pins this list).
 */
export const PUBLIC_SITE_SETTINGS_FIELDS = [
  "id",
  "storeName",
  "logoUrl",
  "brandStoryImageUrl",
  "phone",
  "email",
  "address",
  "facebookUrl",
  "instagramUrl",
  "whatsappNumber",
  "tiktokUrl",
  "isMaintenanceMode",
  "minimumOrderAmount",
  "freeShippingThreshold",
  "codEnabled",
  "codFee",
  "codMaxAmount",
  "cardPaymentEnabled",
  "instapayEnabled",
  "instapayAddress",
  "vodafoneCashEnabled",
  "vodafoneCashNumber",
  "metaPixelId",
  "businessHours",
  "createdAt",
  "updatedAt",
] as const;

type SettingsRow = Record<string, unknown>;

/**
 * cardPaymentAvailable: the business switch AND the server gate, as a boolean only (no gate value,
 * key or payment configuration). The storefront offers card payment only when it is true, order
 * creation enforces the same rule, and the dashboard shows it next to its own switch.
 */
function withCardAvailability<T extends SettingsRow>(settings: T): T & { cardPaymentAvailable: boolean } {
  return { ...settings, cardPaymentAvailable: isCardPaymentAvailable(settings) };
}

/**
 * Dashboard only (settings.view): also says whether the server gate is open, so the payment
 * settings screen can explain why turning its own switch on does not make card payment available.
 * A boolean only; never part of the public response.
 */
function forDashboard<T extends SettingsRow>(settings: T) {
  return { ...withCardAvailability(settings), cardPaymentGateOpen: isCardPaymentsGateOpen() };
}

export function toPublicSiteSettings(settings: SettingsRow): SettingsRow & { cardPaymentAvailable: boolean } {
  const out: SettingsRow = {};
  for (const field of PUBLIC_SITE_SETTINGS_FIELDS) {
    if (field in settings) out[field] = settings[field];
  }
  return withCardAvailability(out);
}

@ApiTags("settings")
@Controller("api/v1/settings")
export class SiteSettingsController {
  constructor(private readonly settingsService: SettingsService) {}

  @Get("site/public")
  @PublicCache(15, 30)
  @Throttle({ default: { limit: getPublicReadThrottleLimit(), ttl: 60000 } })
  @ApiOperation({ summary: "Get public site settings" })
  @ApiResponse({ status: 200, description: "Public site settings returned." })
  async getPublicSiteSettings() {
    return toPublicSiteSettings(await this.settingsService.getSiteSettings());
  }

  @Get("site")
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @RequirePermission("settings.view")
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Get site settings (Admin)" })
  @ApiResponse({ status: 200, description: "Site settings returned." })
  async getSiteSettings() {
    return forDashboard(await this.settingsService.getSiteSettings());
  }

  @Patch("site")
  @UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
  @RequirePermission("settings.edit")
  @Roles("ADMIN")
  @ApiBearerAuth()
  @ApiOperation({ summary: "Update site settings (Admin)" })
  @ApiResponse({ status: 200, description: "Site settings updated." })
  async updateSiteSettings(@Body() dto: UpdateSiteSettingsDto, @Req() req?: { user?: { id?: string } }) {
    return forDashboard(
      await this.settingsService.updateSiteSettings(dto, { userId: req?.user?.id, source: "dashboard" }),
    );
  }
}
