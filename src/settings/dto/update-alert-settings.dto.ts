import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsArray, IsBoolean, IsEmail, IsInt, IsNumber, IsOptional, Max, Min } from "class-validator";

export class UpdateAlertSettingsDto {
  @ApiPropertyOptional({ example: 5, description: "Threshold quantity for low stock alerts" })
  @IsOptional()
  @IsInt()
  @Min(0)
  lowStockThreshold?: number;

  @ApiPropertyOptional({ example: ["alerts@rive.com"], description: "List of email addresses to receive alerts" })
  @IsOptional()
  @IsArray()
  @IsEmail({}, { each: true })
  alertEmails?: string[];

  @ApiPropertyOptional({ example: true, description: "Toggle new order email alerts" })
  @IsOptional()
  @IsBoolean()
  newOrderAlertsEnabled?: boolean;

  @ApiPropertyOptional({ example: true, description: "Toggle low stock email alerts" })
  @IsOptional()
  @IsBoolean()
  lowStockAlertsEnabled?: boolean;

  @ApiPropertyOptional({ example: true, description: "Toggle failed payment email alerts" })
  @IsOptional()
  @IsBoolean()
  failedPaymentAlertsEnabled?: boolean;

  @ApiPropertyOptional({
    example: 15,
    description: "Minutes before reminding about an unconfirmed cash order (0 = off)",
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  pendingReminderMinutes?: number;

  @ApiPropertyOptional({ example: 5000, description: "Daily sales goal in EGP (null = off)", nullable: true })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(10_000_000)
  dailySalesTarget?: number | null;

  @ApiPropertyOptional({
    example: 25,
    description: "Warn when an order's margin is below this percent (null = off)",
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(95)
  lowProfitPercent?: number | null;
}
