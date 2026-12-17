import { Body, Controller, Get, Header, Post, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { AuthenticatedRequest } from "../common/types/authenticated-request";
import { CustomersService } from "./customers.service";
import { CreateDeletionRequestDto } from "./dto/create-deletion-request.dto";

@ApiTags("me")
@Controller(["api/me", "api/v1/me"])
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class MeDeletionController {
  constructor(private readonly customersService: CustomersService) {}

  @Post("deletion-request")
  @ApiOperation({ summary: "Submit data deletion request (Customer)" })
  @ApiResponse({ status: 201, description: "Deletion request submitted successfully." })
  async createDeletionRequest(@Req() req: AuthenticatedRequest, @Body() dto: CreateDeletionRequestDto) {
    return this.customersService.createDeletionRequest(req.user!.id, dto);
  }

  @Get("data-export")
  @Throttle({ default: { limit: 3, ttl: 3600000 } })
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Download my own personal data as JSON (Customer)" })
  @ApiResponse({ status: 200, description: "The customer's account, orders, wishlist, reviews and deletion requests." })
  async exportOwnData(@Req() req: AuthenticatedRequest) {
    return this.customersService.exportOwnData(req.user!.id);
  }
}
