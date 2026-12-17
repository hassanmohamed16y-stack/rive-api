import { Body, Controller, HttpCode, HttpStatus, Post, Req } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { RecordVisitDto } from "./dto/record-visit.dto";
import { VisitsService } from "./visits.service";

@ApiTags("visits")
@Controller("api/v1/visits")
export class VisitsController {
  constructor(private readonly visits: VisitsService) {}

  /**
   * D3: the store reports ONE page view, only for a visitor who accepted analytics. Always answers 204 (the visitor learns nothing
   * about what was counted). Nothing about the visitor is stored: see visit-hash.ts and docs/PRIVACY_AND_RETENTION.md.
   */
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Count one anonymous page view (consented visitors only; no personal data stored)" })
  async record(
    @Body() dto: RecordVisitDto,
    @Req() req: { ip?: string; headers: Record<string, string | string[] | undefined> },
  ) {
    const ua = req.headers["user-agent"];
    await this.visits.record(dto, req.ip, typeof ua === "string" ? ua.slice(0, 300) : undefined);
  }
}
