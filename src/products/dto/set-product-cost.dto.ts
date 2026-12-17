import { ApiProperty } from "@nestjs/swagger";
import { MAX_MONEY } from "../../common/dto/limits";
import { Type } from "class-transformer";
import { IsNumber, Min, Max } from "class-validator";

export class SetProductCostDto {
  @ApiProperty({ example: 180, description: "Purchase cost per piece, in EGP" })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_MONEY)
  costPrice!: number;
}
