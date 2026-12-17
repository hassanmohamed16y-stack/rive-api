import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, MaxLength } from "class-validator";

export class CreateDeletionRequestDto {
  @ApiPropertyOptional({ example: "Closing account permanently" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  reason?: string;
}
