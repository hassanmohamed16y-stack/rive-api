import { MAX_LIST_ITEMS } from "../../common/dto/limits";
import { ApiProperty } from "@nestjs/swagger";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, MaxLength } from "class-validator";

export class ReorderProductsDto {
  @ApiProperty({
    example: ["prod_1", "prod_2", "prod_3"],
    description: "Ordered array of product IDs",
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_LIST_ITEMS)
  @IsString({ each: true })
  @MaxLength(128, { each: true })
  productIds!: string[];
}
