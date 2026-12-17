import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from "class-validator";

export const RETURN_TYPES = ["RETURN", "EXCHANGE"] as const;
export const RETURN_STATUSES = ["REQUESTED", "RECEIVED", "INSPECTED", "APPROVED", "REJECTED", "CLOSED"] as const;
export const INSPECTION_RESULTS = ["PASSED", "FAILED"] as const;

export class ReturnItemDto {
  @ApiProperty()
  @IsString()
  @MaxLength(100)
  sku!: string;

  @ApiProperty()
  @IsInt()
  @Min(1)
  @Max(50)
  qty!: number;
}

export class CreateReturnRequestDto {
  @ApiProperty({ description: "Order id or order number" })
  @IsString()
  @MaxLength(100)
  order!: string;

  @ApiProperty({ enum: RETURN_TYPES })
  @IsIn(RETURN_TYPES as unknown as string[])
  type!: string;

  @ApiProperty()
  @IsString()
  @MinLength(2)
  @MaxLength(500)
  reason!: string;

  @ApiPropertyOptional({ type: [ReturnItemDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ReturnItemDto)
  items?: ReturnItemDto[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class UpdateReturnRequestDto {
  @ApiProperty({ enum: RETURN_STATUSES })
  @IsIn(RETURN_STATUSES as unknown as string[])
  status!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class ReturnsQueryDto {
  @ApiPropertyOptional({ enum: RETURN_STATUSES })
  @IsOptional()
  @IsIn(RETURN_STATUSES as unknown as string[])
  status?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** Phase 4C: the goods came back. */
export class ReceiveReturnDto {
  @ApiPropertyOptional({ description: "What came back (condition of the parcel, carrier, ...)" })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

/** Phase 4C: what the inspection found. The note is mandatory. */
export class InspectReturnDto {
  @ApiProperty({ enum: INSPECTION_RESULTS })
  @IsIn(INSPECTION_RESULTS as unknown as string[])
  result!: "PASSED" | "FAILED";

  @ApiProperty({ minLength: 5, maxLength: 1000 })
  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  note!: string;
}

/** Phase 4C: approval or rejection (returns.approve). The note is mandatory. */
export class DecideReturnDto {
  @ApiProperty({ minLength: 5, maxLength: 1000 })
  @IsString()
  @MinLength(5)
  @MaxLength(1000)
  note!: string;
}
