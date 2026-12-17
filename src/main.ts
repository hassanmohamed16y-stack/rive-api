import { resolveTrustProxyHops } from "./common/utils/trust-proxy";
import { redactUrl } from "./common/utils/redact";
import { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import * as Sentry from "@sentry/nestjs";
import { configureApp } from "./app.config";
import { AppModule } from "./app.module";
import { validateEnvironment } from "./config/environment.validation";

// Ensure environment variables are validated as the very first operation at startup
try {
  validateEnvironment();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error("==========================================================================");
  console.error("❌ CRITICAL ENVIRONMENT CONFIGURATION ERROR / خطأ حرجي في تهيئة البيئة:");
  console.error(message);
  console.error("==========================================================================");
  process.exit(1);
}

if (process.env.SENTRY_DSN?.trim()) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN.trim(),
    environment: process.env.NODE_ENV ?? "development",
    tracesSampleRate: 1.0,
    // RIV-REV-063: never ship credentials in URLs / headers / bodies to Sentry.
    beforeSend(event) {
      if (event.request) {
        if (event.request.url) event.request.url = redactUrl(event.request.url);
        if (event.request.query_string) event.request.query_string = "[REDACTED]";
        delete event.request.cookies;
        delete event.request.data;
        if (event.request.headers) {
          for (const h of Object.keys(event.request.headers)) {
            if (/^(authorization|cookie|x-internal-cron-secret|x-csrf-token)$/i.test(h))
              delete event.request.headers[h];
          }
        }
      }
      return event;
    },
  });
}

export async function createApp(): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    bodyParser: false,
    rawBody: true,
  });
  // Required behind reverse proxies (Nginx/ALB/Cloudflare) so req.ip reflects the real client.
  // Without this, Nest/Express sees only the proxy IP, which breaks ThrottlerGuard and IP-based logging.
  // The value must equal the real number of proxies in front (see utils/trust-proxy.ts); the API port must
  // never be reachable except through them, or a client can forge X-Forwarded-For and dodge the rate limits.
  const trustProxyHops = resolveTrustProxyHops(process.env.TRUST_PROXY_HOPS);
  app.getHttpAdapter().getInstance().set("trust proxy", trustProxyHops);
  app.enableShutdownHooks();
  configureApp(app);
  return app;
}

let cachedServer: any;

export default async function handler(req: any, res: any) {
  if (!cachedServer) {
    const app = await createApp();
    await app.init();
    cachedServer = app.getHttpAdapter().getInstance();
  }
  return cachedServer(req, res);
}

async function bootstrap() {
  const app = await createApp();
  await app.listen(process.env.PORT ?? 3000);
}

if (!process.env.VERCEL && require.main === module) {
  void bootstrap();
}
