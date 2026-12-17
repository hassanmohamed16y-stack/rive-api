import { redactUrl } from "./common/utils/redact";
import { ForbiddenException, INestApplication, Logger, ValidationPipe } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import * as bodyParser from "body-parser";
import * as express from "express";
import helmet from "helmet";
import { HttpExceptionFilter, mapKnownClientError } from "./common/filters/http-exception.filter";
import { requestLoggingMiddleware } from "./common/middleware/request-logging.middleware";
import { isLocalOnlyEnvironment } from "./common/utils/environment";
import { AlertService } from "./health/alert.service";
import { parseOrigins } from "./common/utils/origin";
import { assertJsonDepth } from "./common/utils/json-depth";

export function configureApp(app: INestApplication) {
  app.use(requestLoggingMiddleware);
  // The API is never a search result, even after the store is opened to Google
  // (the proxy-level noindex is removed from the store host at launch).
  app.use((_req: unknown, res: { setHeader(name: string, value: string): void }, next: () => void) => {
    res.setHeader("X-Robots-Tag", "noindex, nofollow");
    next();
  });
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: [`'self'`],
          imgSrc: [`'self'`, "data:", "https:"],
          scriptSrc: [`'self'`],
          objectSrc: [`'none'`],
          upgradeInsecureRequests: [],
        },
      },
      crossOriginEmbedderPolicy: false,
      hsts: process.env.NODE_ENV === "production",
    }),
  );

  app.use(["/api/v1/payments/webhook", "/api/v1/payments/paymob-webhook"], express.raw({ type: "application/json" }));
  const jsonParser = bodyParser.json({
    limit: "1mb",
    type: (request) =>
      Boolean(request.headers["content-type"]?.includes("json")) &&
      !request.url?.startsWith("/api/v1/payments/webhook") &&
      !request.url?.startsWith("/api/v1/payments/paymob-webhook"),
    verify: (req: any, _res, buf) => {
      req.rawBody = buf;
      assertJsonDepth(buf);
    },
  });
  // Broken JSON or a too-large body is the client's mistake: answer 400 / 413 as JSON,
  // never Express's default HTML error page.
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) =>
    jsonParser(req, res, (error?: unknown) => {
      if (!error) return next();
      const mapped = mapKnownClientError(error) ?? { status: 400, message: "Malformed JSON body" };
      res.status(mapped.status).json({
        statusCode: mapped.status,
        timestamp: new Date().toISOString(),
        path: redactUrl(req.url),
        method: req.method,
        error: mapped.message,
      });
    }),
  );

  const configuredOrigins = [
    ...parseOrigins(process.env.FRONTEND_URL),
    ...parseOrigins(process.env.ADMIN_FRONTEND_URL),
  ];
  const developmentOrigins = [
    "http://localhost:3000",
    "http://localhost:3001",
    "http://127.0.0.1:3000",
    "http://127.0.0.1:3001",
  ];
  const allowedOrigins = isLocalOnlyEnvironment()
    ? Array.from(new Set([...configuredOrigins, ...developmentOrigins]))
    : Array.from(new Set(configuredOrigins));

  const logger = new Logger("CORS");

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      logger.warn(`CORS rejected origin: ${origin} | allowed: ${allowedOrigins.join(", ")}`);
      callback(new ForbiddenException("CORS policy violation"), false);
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "Accept",
      "X-Order-Access-Token",
      // Admin refunds: lets the dashboard retry a refund safely (F-04)
      "Idempotency-Key",
      // Optional Cloudflare Turnstile response (see common/guards/turnstile.guard.ts)
      "X-Turnstile-Token",
      // Dashboard cookie sessions (ADMIN-TOK-01): the mode switch and the CSRF value
      "X-Auth-Mode",
      "X-CSRF-Token",
    ],
    // The dashboard reads the file name and the customers-export size headers from these answers.
    exposedHeaders: ["Content-Disposition", "X-Export-Total-Matched", "X-Export-Count", "X-Export-Truncated"],
    maxAge: 86400,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      forbidUnknownValues: true,
      stopAtFirstError: true,
      validationError: { value: false },
    }),
  );
  // The ONE global exception filter. It gets AlertService from the app when the app has it
  // (the real AppModule does), so 5xx errors alert the team; Sentry is called by the filter
  // either way. A second registration through APP_FILTER was never used (M-01).
  app.useGlobalFilters(new HttpExceptionFilter(resolveAlertService(app)));

  // JWT_SECRET presence outside local development/test is enforced at module-load time
  // in auth.module.ts / jwt.strategy.ts (the single source of truth for this check),
  // so no duplicate check is needed here.

  const config = new DocumentBuilder()
    .setTitle("RIVE Luxury Store API")
    .setDescription("Luxury e-commerce backend for the RIVE storefront")
    .setVersion("1.0")
    .addBearerAuth()
    .addTag("products")
    .addTag("categories")
    .addTag("orders")
    .addTag("auth")
    .addTag("internal")
    .addTag("health")
    .build();

  const document = SwaggerModule.createDocument(app, config);
  if (isLocalOnlyEnvironment()) {
    SwaggerModule.setup("api/docs", app, document);
  }
}

/** AlertService if the application provides one (tests may build smaller modules without it). */
export function resolveAlertService(app: Pick<INestApplication, "get">): AlertService | undefined {
  try {
    return app.get(AlertService, { strict: false });
  } catch {
    return undefined;
  }
}
