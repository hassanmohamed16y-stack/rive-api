import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class UpdateInternalNoteDto {
  @ApiPropertyOptional({ example: "Updated internal note content." })
  @IsString()
  @MaxLength(5000)
  @IsNotEmpty()
  @IsOptional()
  content?: string;
}
