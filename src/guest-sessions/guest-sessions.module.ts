import { Module } from "@nestjs/common";
import { PrismaModule } from "../prisma/prisma.module";
import { GuestSessionsController } from "./guest-sessions.controller";
import { InternalGuestSessionsController } from "./internal-guest-sessions.controller";
import { GuestSessionsService } from "./guest-sessions.service";

@Module({
  imports: [PrismaModule],
  controllers: [GuestSessionsController, InternalGuestSessionsController],
  providers: [GuestSessionsService],
  exports: [GuestSessionsService],
})
export class GuestSessionsModule {}
