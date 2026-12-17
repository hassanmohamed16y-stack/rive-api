import { Global, Module } from "@nestjs/common";
import { SettingsModule } from "../settings/settings.module";
import { InternalTelegramController, TelegramWebhookController } from "./telegram.controller";
import { TelegramService } from "./telegram.service";

@Global()
@Module({
  imports: [SettingsModule],
  controllers: [TelegramWebhookController, InternalTelegramController],
  providers: [TelegramService],
  exports: [TelegramService],
})
export class TelegramModule {}
