import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { RequireAgentScope } from "../agent-api/agent-principal";
import { AgentServiceTokenGuard } from "../agent-api/agent-service-token.guard";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { RequirePermission } from "../auth/permissions.decorator";
import { PermissionsGuard } from "../auth/permissions.guard";
import { Roles } from "../auth/roles.decorator";
import { RolesGuard } from "../auth/roles.guard";
import { getAdminThrottleLimit } from "../common/utils/throttling";
import {
  CreateReturnRequestDto,
  DecideReturnDto,
  InspectReturnDto,
  ReceiveReturnDto,
  ReturnsQueryDto,
  UpdateReturnRequestDto,
} from "./dto/returns.dto";
import { ReturnsService } from "./returns.service";

type AdminRequest = { user?: { id: string } };

@ApiTags("admin-returns")
@Throttle({ default: { limit: getAdminThrottleLimit(), ttl: 60000 } })
@Controller("api/v1/admin/returns")
@UseGuards(JwtAuthGuard, RolesGuard, PermissionsGuard)
@Roles("ADMIN")
@ApiBearerAuth()
export class AdminReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Get()
  @RequirePermission("orders.view")
  @ApiOperation({ summary: "Return / exchange requests (newest first)" })
  list(@Query() query: ReturnsQueryDto) {
    return this.returns.list(query);
  }

  @Post()
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Open a return / exchange request for a shipped or delivered order" })
  create(@Req() req: AdminRequest, @Body() dto: CreateReturnRequestDto) {
    return this.returns.create(dto, { userId: req.user?.id, source: "admin" });
  }

  @Patch(":id")
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Mark a return received or close it (approval and rejection have their own routes)" })
  update(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: UpdateReturnRequestDto) {
    return this.returns.updateStatus(id, dto.status, dto.note, req.user?.id);
  }

  @Post(":id/receive")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Record that the returned goods physically came back" })
  receive(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: ReceiveReturnDto) {
    return this.returns.transition(id, "receive", { note: dto.note }, req.user?.id);
  }

  @Post(":id/inspect")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("orders.update_status")
  @ApiOperation({ summary: "Record the inspection result (PASSED / FAILED) with a note" })
  inspect(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: InspectReturnDto) {
    return this.returns.transition(id, "inspect", { note: dto.note, result: dto.result }, req.user?.id);
  }

  @Post(":id/approve")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("returns.approve")
  @ApiOperation({ summary: "Approve an inspected return (allows refunding a shipped / delivered card order)" })
  approve(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: DecideReturnDto) {
    return this.returns.transition(id, "approve", { note: dto.note }, req.user?.id);
  }

  @Post(":id/reject")
  @HttpCode(HttpStatus.OK)
  @RequirePermission("returns.approve")
  @ApiOperation({ summary: "Reject a return, with a note" })
  reject(@Req() req: AdminRequest, @Param("id") id: string, @Body() dto: DecideReturnDto) {
    return this.returns.transition(id, "reject", { note: dto.note }, req.user?.id);
  }
}

/** The agent (n8n / WhatsApp bot) opens return requests for the team to decide. */
@ApiTags("agent")
@ApiBearerAuth()
@Throttle({ default: { limit: 60, ttl: 60000 } })
@UseGuards(AgentServiceTokenGuard)
@Controller("api/v1/agent/returns")
export class AgentReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Post()
  @RequireAgentScope("orders:write")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Open a return / exchange request (team decides in the admin app)" })
  create(@Body() dto: CreateReturnRequestDto) {
    return this.returns.create(dto, { source: "agent" });
  }
}
