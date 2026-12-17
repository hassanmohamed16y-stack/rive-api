import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsInt, IsOptional, Max, Min } from "class-validator";

/** P2b-S3-002: hard cap for the dashboard "recent" lists (they are reachable with stats.view only). */
export const DASHBOARD_RECENT_MAX_LIMIT = 50;

export class DashboardLimitQueryDto {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: DASHBOARD_RECENT_MAX_LIMIT, default: 5 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(DASHBOARD_RECENT_MAX_LIMIT)
  limit = 5;
}
