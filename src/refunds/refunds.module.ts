import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { AdminRefundsController } from "./refunds.controller";
import { RefundsService } from "./refunds.service";

@Module({
  imports: [PrismaModule],
  controllers: [AdminRefundsController],
  providers: [RefundsService],
  exports: [RefundsService],
})
export class RefundsModule {}
