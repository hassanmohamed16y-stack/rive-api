import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsNotEmpty, IsString, MaxLength } from "class-validator";

export class CreateInternalNoteDto {
  @ApiProperty({ example: "Customer requested expedited shipping.", description: "Internal note content" })
  @IsString()
  @MaxLength(5000)
  @IsNotEmpty()
  content!: string;

  @ApiProperty({ example: "Order", enum: ["Order", "User"], description: "Entity type: Order or User (a customer)" })
  @IsString()
  @IsIn(["Order", "User"])
  entityType!: string;

  @ApiProperty({ example: "ord_12345", description: "Entity ID" })
  @IsString()
  @MaxLength(128)
  @IsNotEmpty()
  entityId!: string;
}
