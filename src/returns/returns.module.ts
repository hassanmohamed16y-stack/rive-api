import { Module } from "@nestjs/common";
import { AgentServiceTokenGuard } from "../agent-api/agent-service-token.guard";
import { AuditLogModule } from "../audit-log/audit-log.module";
import { PrismaModule } from "../prisma/prisma.module";
import { AdminReturnsController, AgentReturnsController } from "./returns.controller";
import { ReturnsService } from "./returns.service";

@Module({
  imports: [PrismaModule, AuditLogModule],
  controllers: [AdminReturnsController, AgentReturnsController],
  providers: [ReturnsService, AgentServiceTokenGuard],
  exports: [ReturnsService],
})
export class ReturnsModule {}
