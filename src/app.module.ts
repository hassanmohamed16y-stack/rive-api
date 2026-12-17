import { Module } from "@nestjs/common";
import { APP_GUARD, APP_INTERCEPTOR } from "@nestjs/core";
import { TurnstileGuard } from "./common/guards/turnstile.guard";
import { CsrfGuard } from "./auth/csrf.guard";
import { StorefrontRevalidateInterceptor } from "./common/cache/storefront-revalidate.interceptor";
import { ThrottlerModule } from "@nestjs/throttler";
import { AppThrottlerGuard } from "./common/guards/app-throttler.guard";
import { resolveDefaultThrottleLimit } from "./common/utils/throttling";
import { AuditLogModule } from "./audit-log/audit-log.module";
import { AuthModule } from "./auth/auth.module";
import { CategoriesModule } from "./categories/categories.module";
import { CouponsModule } from "./coupons/coupons.module";
import { ReferralsModule } from "./referrals/referrals.module";
import { BundlesModule } from "./bundles/bundles.module";
import { CartSessionsModule } from "./cart-sessions/cart-sessions.module";
import { GuestSessionsModule } from "./guest-sessions/guest-sessions.module";
import { ReviewsModule } from "./reviews/reviews.module";
import { WishlistModule } from "./wishlist/wishlist.module";
import { AnalyticsModule } from "./analytics/analytics.module";
import { VisitsModule } from "./visits/visits.module";
import { DashboardModule } from "./dashboard/dashboard.module";
import { CollectionsModule } from "./collections/collections.module";
import { EmailModule } from "./email/email.module";
import { HealthModule } from "./health/health.module";
import { IntegrationsModule } from "./integrations/integrations.module";
import { NotificationsModule } from "./notifications/notifications.module";
import { OrdersModule } from "./orders/orders.module";
import { PaymentModule } from "./payment/payment.module";
import { PrismaModule } from "./prisma/prisma.module";
import { ProductsModule } from "./products/products.module";
import { MaintenanceGuard } from "./settings/maintenance.guard";
import { SettingsModule } from "./settings/settings.module";
import { AutomationModule } from "./automation/automation.module";
import { AgentEventsModule } from "./agent-events/agent-events.module";
import { TelegramModule } from "./telegram/telegram.module";
import { PushModule } from "./push/push.module";
import { ReturnsModule } from "./returns/returns.module";
import { AgentApiModule } from "./agent-api/agent-api.module";
import { ShippingZonesModule } from "./shipping-zones/shipping-zones.module";
import { SystemListsModule } from "./system-lists/system-lists.module";
import { UploadModule } from "./upload/upload.module";
import { BannersModule } from "./banners/banners.module";
import { MessageTemplatesModule } from "./message-templates/message-templates.module";
import { ExportModule } from "./export/export.module";
import { StaticPagesModule } from "./static-pages/static-pages.module";
import { InternalNotesModule } from "./internal-notes/internal-notes.module";
import { CustomersModule } from "./customers/customers.module";
import { SuppliersModule } from "./suppliers/suppliers.module";
import { ExpensesModule } from "./expenses/expenses.module";
import { RefundsModule } from "./refunds/refunds.module";

@Module({
  imports: [
    ExportModule,
    CustomersModule,
    SuppliersModule,
    ExpensesModule,
    RefundsModule,
    BannersModule,
    MessageTemplatesModule,
    StaticPagesModule,
    InternalNotesModule,
    ThrottlerModule.forRoot([
      {
        ttl: 60000, // 1 minute in milliseconds
        // 10/min for public routes, admin limit for routes that need ADMIN
        limit: resolveDefaultThrottleLimit,
      },
    ]),
    PrismaModule,
    AuditLogModule,
    EmailModule,
    AuthModule,
    AutomationModule,
    AgentEventsModule,
    TelegramModule,
    PushModule,
    ReturnsModule,
    AgentApiModule,
    CategoriesModule,
    CouponsModule,
    ReferralsModule,
    BundlesModule,
    CartSessionsModule,
    GuestSessionsModule,
    ReviewsModule,
    WishlistModule,
    AnalyticsModule,
    VisitsModule,
    DashboardModule,
    CollectionsModule,
    HealthModule,
    ProductsModule,
    PaymentModule,
    OrdersModule,
    UploadModule,
    SettingsModule,
    NotificationsModule,
    IntegrationsModule,
    SystemListsModule,
    ShippingZonesModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: MaintenanceGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: StorefrontRevalidateInterceptor,
    },
    {
      // Optional bot check on the public sign-up / coupon / tracking / checkout routes (off unless TURNSTILE_SECRET is set).
      provide: APP_GUARD,
      useClass: TurnstileGuard,
    },
    {
      // Unsafe requests authenticated only by a dashboard cookie need the CSRF header + an allowed Origin (ADMIN-TOK-01).
      provide: APP_GUARD,
      useClass: CsrfGuard,
    },
  ],
})
export class AppModule {}
