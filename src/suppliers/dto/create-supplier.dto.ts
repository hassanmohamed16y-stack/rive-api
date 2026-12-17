import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

export class CreateSupplierDto {
  @ApiProperty({ example: "Egyptian Cotton Co." })
  @IsString()
  @MaxLength(255)
  @IsNotEmpty()
  name!: string;

  @ApiPropertyOptional({ example: "Ahmed Hassan" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  contactName?: string;

  @ApiPropertyOptional({ example: "contact@cotton.eg" })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiPropertyOptional({ example: "+201000000000" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  phone?: string;

  @ApiPropertyOptional({ example: "10 Industrial Zone, Cairo" })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  address?: string;

  @ApiPropertyOptional({ example: "Primary fabric supplier" })
  @IsOptional()
  @IsString()
  @MaxLength(5000)
  notes?: string;
}
