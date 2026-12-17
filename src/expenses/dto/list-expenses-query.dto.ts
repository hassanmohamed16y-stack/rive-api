import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsDateString, IsOptional, IsString, MaxLength } from "class-validator";
import { PaginationDto } from "../../common/dto/pagination.dto";

export class ListExpensesQueryDto extends PaginationDto {
  @ApiPropertyOptional({ description: "Filter by category" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  category?: string;

  @ApiPropertyOptional({ description: "Filter by supplierId" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  supplierId?: string;

  @ApiPropertyOptional({ description: "Start date (ISO)" })
  @IsOptional()
  @IsDateString()
  @MaxLength(64)
  startDate?: string;

  @ApiPropertyOptional({ description: "End date (ISO)" })
  @IsOptional()
  @IsDateString()
  @MaxLength(64)
  endDate?: string;
}
