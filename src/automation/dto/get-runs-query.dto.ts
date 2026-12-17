import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { MAX_PAGE } from "../../common/dto/limits";
import { IsInt, IsOptional, IsString, Min, Max, MaxLength } from "class-validator";

export class GetRunsQueryDto {
  @ApiPropertyOptional({ default: 1, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE)
  page?: number = 1;

  @ApiPropertyOptional({ default: 20, minimum: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ description: "Filter run logs by workflow ID" })
  @IsOptional()
  @IsString()
  @MaxLength(128)
  workflowId?: string;
}
