import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_MONEY } from "../../common/dto/limits";
import { IsDateString, IsNotEmpty, IsNumber, IsOptional, IsString, Min, MaxLength, Max } from "class-validator";

export class CreateExpenseDto {
  @ApiProperty({ example: "Fabric Materials Purchase" })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  title!: string;

  @ApiProperty({ example: "Materials" })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  category!: string;

  @ApiProperty({ example: 1500.5 })
  @IsNumber()
  @Min(0)
  @Max(MAX_MONEY)
  amount!: number;

  @ApiProperty({ example: "2026-09-01T00:00:00.000Z" })
  @IsDateString()
  date!: string;

  @ApiPropertyOptional({ example: "sup_123" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  supplierId?: string;

  @ApiPropertyOptional({ example: "Bulk silk order" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  notes?: string;
}
