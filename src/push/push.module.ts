import { Global, Module } from "@nestjs/common";
import { AgentServiceTokenGuard } from "../agent-api/agent-service-token.guard";
import { AdminPushController, AdminReportsController, AgentAlertsController } from "./push.controller";
import { ReportsService } from "./reports.service";
import { PushService } from "./push.service";

/** Global so orders, payments and auth can add notifications without import cycles. */
@Global()
@Module({
  controllers: [AdminPushController, AgentAlertsController, AdminReportsController],
  providers: [PushService, ReportsService, AgentServiceTokenGuard],
  exports: [PushService, ReportsService],
})
export class PushModule {}
