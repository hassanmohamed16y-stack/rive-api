import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class CreatePermissionDto {
  @ApiProperty({ description: "Unique technical permission key", example: "orders.delete" })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  key!: string;

  @ApiPropertyOptional({ description: "Arabic display name/label for permission", example: "حذف الطلبات" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  name?: string;

  @ApiPropertyOptional({ description: "Arabic display name/label for permission", example: "حذف الطلبات" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  label?: string;
}
