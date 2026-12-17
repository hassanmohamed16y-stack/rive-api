import { ApiPropertyOptional } from "@nestjs/swagger";
import { IsIn, IsOptional, IsString, Matches } from "class-validator";
import { KPI_PERIODS, KpiPeriod } from "../kpi-period";

export class DashboardKpisQueryDto {
  @ApiPropertyOptional({ enum: KPI_PERIODS, default: "30d" })
  @IsOptional()
  @IsIn(KPI_PERIODS as unknown as string[])
  period: KpiPeriod = "30d";

  @ApiPropertyOptional({ description: "custom only: first Cairo day, YYYY-MM-DD" })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  from?: string;

  @ApiPropertyOptional({ description: "custom only: last Cairo day, YYYY-MM-DD" })
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  to?: string;
}
