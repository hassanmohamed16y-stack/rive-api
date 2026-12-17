import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsOptional, IsString, MaxLength } from "class-validator";

export class RejectDeletionRequestDto {
  @ApiPropertyOptional({ example: "Dispute pending" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  adminNotes?: string;
}
