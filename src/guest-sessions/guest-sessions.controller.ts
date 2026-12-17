import { Body, Controller, Get, Headers, HttpCode, Post } from "@nestjs/common";
import { ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { GuestSessionsService } from "./guest-sessions.service";
import { AppendGuestEntryDto, ClearGuestEntriesDto } from "./dto/guest-session.dto";

/** Called by the storefront's own server (the browser never talks to these routes); the session id is a bearer secret. */
@ApiTags("guest-sessions")
@ApiHeader({ name: "X-Guest-Session", required: true })
@Controller("api/v1/guest-sessions")
export class GuestSessionsController {
  constructor(private readonly service: GuestSessionsService) {}

  @Post("entries")
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: "Add an order (verified by its access token) to a guest browser session" })
  append(@Headers("x-guest-session") sid: string | undefined, @Body() dto: AppendGuestEntryDto) {
    return this.service.append(sid, dto.orderNumber, dto.token);
  }

  @Get("entries")
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @ApiOperation({ summary: "Orders a guest browser session may open" })
  list(@Headers("x-guest-session") sid: string | undefined) {
    return this.service.list(sid);
  }

  @Post("clear")
  @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @ApiOperation({ summary: "Forget one order (or all) of a guest browser session" })
  clear(@Headers("x-guest-session") sid: string | undefined, @Body() dto: ClearGuestEntriesDto) {
    return this.service.clear(sid, dto.orderNumber);
  }
}
