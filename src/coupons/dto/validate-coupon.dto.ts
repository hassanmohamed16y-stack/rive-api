import { ApiProperty } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsNotEmpty, IsNumber, IsString, Min, MaxLength } from "class-validator";

export class ValidateCouponDto {
  @ApiProperty({ example: "SUMMER20" })
  @IsString()
  @MaxLength(64)
  @IsNotEmpty()
  code!: string;

  @ApiProperty({ example: 500 })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  subtotal!: number;
}
