import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { IsInt, IsIn, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from "class-validator";

/** Statuses the agent may set on its own. Money moves are not in this list. */
export const AGENT_ALLOWED_STATUSES = ["CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED", "CANCELLED"] as const;

/** Need the owner's approval (contract §6): never reachable by the agent alone. */
export const OWNER_ONLY_STATUSES = ["PAID", "REFUNDED"] as const;

export class AgentUpdateStatusDto {
  @ApiProperty({ enum: [...AGENT_ALLOWED_STATUSES, ...OWNER_ONLY_STATUSES] })
  @IsString()
  @IsIn([...AGENT_ALLOWED_STATUSES, ...OWNER_ONLY_STATUSES])
  to!: string;

  @ApiPropertyOptional({ maxLength: 300 })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class AgentAddNoteDto {
  @ApiProperty({ minLength: 1, maxLength: 2000 })
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  content!: string;
}

export class AgentSetShipmentDto {
  @ApiProperty({ minLength: 1, maxLength: 50, example: "bosta" })
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  carrier!: string;

  @ApiProperty({ minLength: 1, maxLength: 100 })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(/^[A-Za-z0-9._:-]+$/, {
    message: "tracking_number has invalid characters",
  })
  tracking_number!: string;
}

/** n8n asks the backend whether an incoming signed callback is genuine, so the signing secret never has to live in n8n. */
export class AgentVerifySignatureDto {
  @ApiProperty({ description: "X-Rive-Timestamp header (unix seconds)" })
  @IsInt()
  @Min(0)
  @Max(99999999999)
  timestamp!: number;

  @ApiProperty({ description: "X-Rive-Signature header", maxLength: 200 })
  @IsString()
  @MaxLength(200)
  signature!: string;

  @ApiProperty({ description: "The exact raw request body that was signed", maxLength: 262144 })
  @IsString()
  @MinLength(1)
  @MaxLength(262144)
  raw_body!: string;
}
