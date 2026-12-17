import { ApiPropertyOptional } from "@nestjs/swagger";
import { RefundStatus } from "../../generated/prisma/client";
import { Transform } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from "class-validator";
import { PaginationDto } from "../../common/dto/pagination.dto";

export const REFUND_SORT_FIELDS = ["updatedAt", "createdAt"] as const;

/** GET /api/v1/admin/refunds query. page / limit (max 100) come from PaginationDto. */
export class ListRefundsQueryDto extends PaginationDto {
  @ApiPropertyOptional({
    description: "Comma-separated refund states, e.g. UNKNOWN,PENDING. Omit for all.",
    example: "UNKNOWN,PENDING,PROCESSING",
  })
  @IsOptional()
  @Transform(({ value }) =>
    value === undefined || value === null || value === ""
      ? undefined
      : (Array.isArray(value) ? value : String(value).split(","))
          .map((v: string) => v.trim().toUpperCase())
          .filter(Boolean),
  )
  @IsArray()
  @ArrayMaxSize(5)
  @IsEnum(RefundStatus, { each: true })
  status?: RefundStatus[];

  @ApiPropertyOptional({
    description: "Only refunds that need a person (UNKNOWN, or PENDING / PROCESSING stuck past the recovery window)",
  })
  @IsOptional()
  @Transform(({ value }) =>
    value === "true" || value === true ? true : value === "false" || value === false ? false : value,
  )
  @IsBoolean()
  needsReview?: boolean;

  @ApiPropertyOptional({ description: "Only the refunds of this order" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(/^[A-Za-z0-9_-]+$/)
  orderId?: string;

  @ApiPropertyOptional({ enum: REFUND_SORT_FIELDS, default: "updatedAt" })
  @IsOptional()
  @IsIn(REFUND_SORT_FIELDS)
  sort?: (typeof REFUND_SORT_FIELDS)[number];

  @ApiPropertyOptional({ enum: ["asc", "desc"], default: "desc" })
  @IsOptional()
  @IsIn(["asc", "desc"])
  order?: "asc" | "desc";
}
