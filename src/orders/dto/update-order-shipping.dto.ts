import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, IsUrl, MaxLength, ValidateIf } from "class-validator";

export class UpdateOrderShippingDto {
  @ApiPropertyOptional({ example: "DHL Express", description: "Shipping carrier name" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  carrier?: string;

  @ApiPropertyOptional({ example: "1234567890", description: "Package tracking number" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  trackingNumber?: string;

  @ApiPropertyOptional({ example: "https://dhl.com/track/1234567890", description: "Tracking URL" })
  @IsOptional()
  // "" clears the link. Anything else must be an http(s) URL: the storefront renders it as a link for the
  // customer, so a javascript: / data: value would run script in the store's origin when clicked.
  @ValidateIf((_, value) => value !== "")
  @IsUrl(
    { require_protocol: true, protocols: ["http", "https"] },
    { message: "trackingUrl must be a valid http or https URL" },
  )
  @IsString()
  @MaxLength(2048)
  trackingUrl?: string;

  @ApiPropertyOptional({ example: "123 Nile St, Cairo, Egypt", description: "Shipping delivery address" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  shippingAddress?: string;
}
