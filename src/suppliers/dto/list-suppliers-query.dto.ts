import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, MaxLength } from "class-validator";
import { PaginationDto } from "../../common/dto/pagination.dto";

export class ListSuppliersQueryDto extends PaginationDto {
  @ApiPropertyOptional({ description: "Search query for supplier name, contact, email" })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;
}
