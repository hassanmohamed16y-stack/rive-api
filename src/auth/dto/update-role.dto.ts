import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class UpdateRoleDto {
  @ApiPropertyOptional({ description: "Updated technical role name", example: "inventory_manager_v2" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ description: "Updated Arabic display label", example: "مدير المخزون الرئيسي" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  label?: string;
}
