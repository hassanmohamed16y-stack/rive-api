import { ApiProperty } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";

export class AddToWishlistDto {
  @ApiProperty({ example: "prod_12345" })
  @IsString()
  @MaxLength(128)
  @IsNotEmpty()
  productId!: string;
}
