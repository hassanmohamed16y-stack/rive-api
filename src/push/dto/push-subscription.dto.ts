import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { PUSH_KINDS } from "../push.kinds";
import { IsPushEndpoint } from "./push-endpoint.validator";

const KIND_KEYS = PUSH_KINDS.map((k) => k.kind);

export class PushKeysDto {
  @ApiProperty()
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(100)
  auth!: string;
}

export class PushPreferencesDto {
  @ApiPropertyOptional({ description: "Device name shown in the settings" })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  label?: string | null;

  @ApiPropertyOptional({ type: [String], description: "Kinds to receive; empty = all allowed" })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsIn(KIND_KEYS, { each: true })
  kinds?: string[];

  @ApiPropertyOptional({ description: "Quiet hours start, minutes after midnight (Cairo)" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  quietStart?: number | null;

  @ApiPropertyOptional({ description: "Quiet hours end, minutes after midnight (Cairo)" })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  quietEnd?: number | null;
}

export class CreatePushSubscriptionDto extends PushPreferencesDto {
  @ApiProperty()
  @IsPushEndpoint()
  @MaxLength(1000)
  endpoint!: string;

  @ApiProperty({ type: PushKeysDto })
  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;
}
