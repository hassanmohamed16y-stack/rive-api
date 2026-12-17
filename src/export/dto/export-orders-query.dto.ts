import { ApiPropertyOptional } from "@nestjs/swagger";
import { OrderStatus, PaymentStatus } from "../../generated/prisma/client";
import { IsEnum, IsOptional, IsString, MaxLength } from "class-validator";

export class ExportOrdersQueryDto {
  @ApiPropertyOptional({ enum: ["csv", "xlsx", "pdf"], default: "csv" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  format?: string;

  @ApiPropertyOptional({ enum: OrderStatus })
  @IsOptional()
  @IsEnum(OrderStatus)
  status?: OrderStatus;

  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional()
  @IsEnum(PaymentStatus)
  paymentStatus?: PaymentStatus;

  @ApiPropertyOptional({ description: "Same search as the orders list: order number, customer name / e-mail, phone" })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ description: "Start date (ISO or YYYY-MM-DD)" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  startDate?: string;

  @ApiPropertyOptional({ description: "Alias for startDate" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  from?: string;

  @ApiPropertyOptional({ description: "End date (ISO or YYYY-MM-DD)" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  endDate?: string;

  @ApiPropertyOptional({ description: "Alias for endDate" })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  to?: string;
}
