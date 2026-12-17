import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { AgentAddNoteDto, AgentSetShipmentDto, AgentUpdateStatusDto, AgentVerifySignatureDto } from "./agent-api.dto";
import { AgentApiService } from "./agent-api.service";
import { AgentServiceTokenGuard } from "./agent-service-token.guard";
import { AgentPrincipal, RequireAgentScope } from "./agent-principal";

/**
 * The AI agent's door into the store (EVENTS_CONTRACT.md §6).
 * Read endpoints + safe writes only. Anything that moves money returns 403.
 */
@ApiTags("agent")
@ApiBearerAuth()
@Throttle({ default: { limit: 120, ttl: 60000 } })
@UseGuards(AgentServiceTokenGuard)
@Controller("api/v1/agent")
export class AgentApiController {
  constructor(private readonly agentApi: AgentApiService) {}

  @Get("health")
  @RequireAgentScope("read")
  @ApiOperation({ summary: "Agent token check" })
  health() {
    return {
      ok: true,
      events_enabled: process.env.AGENT_EVENTS_ENABLED === "true",
      test_mode: process.env.AGENT_EVENTS_TEST === "true",
    };
  }

  @Get("orders")
  @RequireAgentScope("read")
  @ApiOperation({ summary: "List orders changed since a date" })
  listOrders(
    @Query("status") status?: string,
    @Query("since") since?: string,
    @Query("phone") phone?: string,
    @Query("limit") limit?: string,
    @Query("cursor") cursor?: string,
  ) {
    return this.agentApi.listOrders({
      status,
      since,
      phone,
      limit: limit ? Number(limit) || 50 : 50,
      cursor,
    });
  }

  @Get("orders/:id")
  @RequireAgentScope("read")
  @ApiOperation({ summary: "One order (id or order number)" })
  getOrder(@Param("id") id: string) {
    return this.agentApi.getOrder(id);
  }

  @Post("orders/:id/status")
  @RequireAgentScope("orders:write")
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({ summary: "Safe status change (no money moves)" })
  updateStatus(
    @Param("id") id: string,
    @Body() dto: AgentUpdateStatusDto,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: { agentPrincipal?: AgentPrincipal },
  ) {
    return this.agentApi.idempotent(
      key,
      `orders/${id}/status`,
      () => this.agentApi.updateStatus(id, dto.to, dto.reason, req.agentPrincipal?.id, req.agentPrincipal?.scopes),
      dto,
    );
  }

  @Post("orders/:id/notes")
  @RequireAgentScope("orders:write")
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({ summary: "Add an internal note visible in the admin panel" })
  addNote(
    @Param("id") id: string,
    @Body() dto: AgentAddNoteDto,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: { agentPrincipal?: AgentPrincipal },
  ) {
    return this.agentApi.idempotent(
      key,
      `orders/${id}/notes`,
      () => this.agentApi.addNote(id, dto.content, req.agentPrincipal?.id),
      dto,
    );
  }

  @Post("orders/:id/shipment")
  @RequireAgentScope("orders:write")
  @HttpCode(HttpStatus.OK)
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiOperation({
    summary: "Record the carrier and tracking number on an order (no status change)",
  })
  setShipment(
    @Param("id") id: string,
    @Body() dto: AgentSetShipmentDto,
    @Headers("idempotency-key") key: string | undefined,
    @Req() req: { agentPrincipal?: AgentPrincipal },
  ) {
    return this.agentApi.idempotent(
      key,
      `orders/${id}/shipment`,
      () => this.agentApi.setShipment(id, dto.carrier, dto.tracking_number, req.agentPrincipal?.id),
      dto,
    );
  }

  @Post("webhook-signature/verify")
  @RequireAgentScope("read")
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: "Check the HMAC signature of a callback sent to n8n (the secret stays in the backend)" })
  verifyWebhookSignature(@Body() dto: AgentVerifySignatureDto) {
    return this.agentApi.verifyWebhookSignature(dto);
  }

  @Get("knowledge")
  @RequireAgentScope("read")
  @ApiOperation({
    summary: "Published static pages (policies) for answering customers",
  })
  listKnowledge() {
    return this.agentApi.listKnowledge();
  }

  @Get("products")
  @RequireAgentScope("read")
  @ApiOperation({ summary: "Products with cost, price and stock per variant" })
  listProducts(@Query("limit") limit?: string, @Query("cursor") cursor?: string) {
    return this.agentApi.listProducts({
      limit: limit ? Number(limit) || 500 : 500,
      cursor,
    });
  }

  @Get("payments")
  @RequireAgentScope("read")
  @ApiOperation({
    summary: "Card payments changed since a date (reconciliation)",
  })
  listPayments(@Query("since") since?: string, @Query("limit") limit?: string, @Query("cursor") cursor?: string) {
    return this.agentApi.listPayments(since, {
      limit: limit ? Number(limit) || 500 : 500,
      cursor,
    });
  }
}
