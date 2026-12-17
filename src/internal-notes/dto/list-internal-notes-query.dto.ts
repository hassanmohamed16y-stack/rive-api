import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsNotEmpty, IsString, MaxLength } from "class-validator";

/** P2b-S2-12: notes are always listed for ONE entity; an unscoped list of every note is not available. */
export class ListInternalNotesQueryDto {
  @ApiProperty({ enum: ["Order", "User"] })
  @IsString()
  @IsIn(["Order", "User"])
  entityType!: string;

  @ApiProperty({ example: "ord_12345" })
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  entityId!: string;
}
