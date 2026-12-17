import { Module } from "@nestjs/common";
import { AuditLogModule } from "../audit-log/audit-log.module";
import { EmailModule } from "../email/email.module";
import { MessageTemplatesModule } from "../message-templates/message-templates.module";
import { PrismaModule } from "../prisma/prisma.module";
import { SettingsModule } from "../settings/settings.module";
import { AdminNotificationsController } from "./admin-notifications.controller";
import { AdminWhatsAppController } from "./admin-whatsapp.controller";
import { AdminWhatsAppService } from "./admin-whatsapp.service";
import {
  AdminNotificationOutboxController,
  InternalNotificationOutboxController,
} from "./outbox/notification-outbox.controller";
import { NotificationOutboxService } from "./outbox/notification-outbox.service";
import { NotificationsService } from "./notifications.service";
import { WhatsAppController } from "./whatsapp.controller";
import { WhatsAppService } from "./whatsapp.service";

@Module({
  imports: [PrismaModule, EmailModule, MessageTemplatesModule, SettingsModule, AuditLogModule],
  controllers: [
    AdminNotificationsController,
    WhatsAppController,
    AdminWhatsAppController,
    AdminNotificationOutboxController,
    InternalNotificationOutboxController,
  ],
  providers: [WhatsAppService, NotificationsService, AdminWhatsAppService, NotificationOutboxService],
  exports: [WhatsAppService, NotificationsService, AdminWhatsAppService, NotificationOutboxService],
})
export class NotificationsModule {}
