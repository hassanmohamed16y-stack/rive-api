import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

/** RIV-REV-018: the activity timeline is read with a cursor (newest first), never "page N of everything". */
export class CustomerActivityQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @ApiPropertyOptional({ description: "meta.nextCursor of the previous response" })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}
