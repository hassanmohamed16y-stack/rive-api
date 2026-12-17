import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from "@nestjs/common";
import * as Sentry from "@sentry/nestjs";
import { Request, Response } from "express";
import { AlertService } from "../../health/alert.service";
import { redactText, redactUrl } from "../utils/redact";
import { readReconcileDetails } from "./reconcile-error-details";

const RATE_LIMIT_WARN_WINDOW_MS = 60_000;
const RATE_LIMIT_WARN_MAX_KEYS = 5_000;

type RequestWithContext = Request & { requestId?: string };

interface HttpExceptionResponseBody {
  message?: string | string[];
}

function isHttpExceptionResponseBody(value: unknown): value is HttpExceptionResponseBody {
  return typeof value === "object" && value !== null;
}

/**
 * Errors that are the client's fault but are not HttpExceptions: database constraint errors
 * (duplicate value, missing row, value too long) and body-parser errors. They become 4xx with
 * a clear message instead of a 500 (and no alert to the team). Messages never echo raw input.
 */
export function mapKnownClientError(exception: unknown): { status: number; message: string } | null {
  const e = exception as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    type?: unknown;
    expose?: unknown;
  } | null;
  if (!e || typeof e !== "object") return null;
  switch (e.code) {
    case "P2002":
      return { status: HttpStatus.CONFLICT, message: "A record with this value already exists" };
    case "P2025":
    case "P2001":
      return { status: HttpStatus.NOT_FOUND, message: "Record not found" };
    case "P2003":
      return { status: HttpStatus.CONFLICT, message: "This record is linked to other data" };
    case "P2000":
      return { status: HttpStatus.BAD_REQUEST, message: "A value is too long" };
    case "P2006":
    case "P2007":
    case "P2023":
      return { status: HttpStatus.BAD_REQUEST, message: "Invalid value" };
    default:
      break;
  }
  if (e.type === "entity.parse.failed") return { status: HttpStatus.BAD_REQUEST, message: "Malformed JSON body" };
  if (e.type === "entity.too.large")
    return { status: HttpStatus.PAYLOAD_TOO_LARGE, message: "Request body is too large" };
  // http-errors (used by body-parser) mark client errors with expose: true. Errors from
  // outside services (Paymob, Meta...) do not, so they still count as our 500s.
  const status = Number(e.status ?? e.statusCode);
  if (e.expose === true && Number.isInteger(status) && status >= 400 && status < 500) {
    return { status, message: "Bad request" };
  }
  return null;
}

@Catch()
@Injectable()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  private readonly rateLimitWarnedAt = new Map<string, number>();

  constructor(@Optional() private readonly alertService?: AlertService) {}

  private shouldWarnRateLimited(request: RequestWithContext): boolean {
    const now = Date.now();
    const key = `${request.ip ?? "unknown"} ${request.method} ${request.path ?? redactUrl(request.url).split("?")[0]}`;
    const last = this.rateLimitWarnedAt.get(key);
    if (last !== undefined && now - last < RATE_LIMIT_WARN_WINDOW_MS) return false;
    if (this.rateLimitWarnedAt.size >= RATE_LIMIT_WARN_MAX_KEYS) {
      for (const [k, t] of this.rateLimitWarnedAt) {
        if (now - t >= RATE_LIMIT_WARN_WINDOW_MS) this.rateLimitWarnedAt.delete(k);
      }
      if (this.rateLimitWarnedAt.size >= RATE_LIMIT_WARN_MAX_KEYS) return false;
    }
    this.rateLimitWarnedAt.set(key, now);
    return true;
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<RequestWithContext>();

    const mapped = exception instanceof HttpException ? null : mapKnownClientError(exception);

    const status =
      exception instanceof HttpException ? exception.getStatus() : (mapped?.status ?? HttpStatus.INTERNAL_SERVER_ERROR);

    const responseBody: unknown =
      exception instanceof HttpException
        ? exception.getResponse()
        : { message: mapped?.message ?? "Internal server error" };

    const message =
      typeof responseBody === "string"
        ? responseBody
        : isHttpExceptionResponseBody(responseBody) && Array.isArray(responseBody.message)
          ? responseBody.message[0]
          : ((isHttpExceptionResponseBody(responseBody) ? responseBody.message : undefined) ?? "Unexpected error");

    // Optional machine-readable reason (e.g. REFUND_FAILED vs REFUND_OUTCOME_UNKNOWN), so a client
    // never has to guess the outcome from the message text. Only plain codes pass through.
    const code =
      exception instanceof HttpException &&
      isHttpExceptionResponseBody(responseBody) &&
      typeof (responseBody as { code?: unknown }).code === "string" &&
      /^[A-Z][A-Z0-9_]{2,63}$/.test((responseBody as { code: string }).code)
        ? (responseBody as { code: string }).code
        : undefined;

    // Paymob reconciliation only (a marked exception with a 502 / 503 status): four validated fields, nothing else
    // from the exception's own response ever reaches the client. See reconcile-error-details.ts.
    const reconcileDetails = readReconcileDetails(exception, status);

    const safeUrl = redactUrl(request.url);
    const payload = {
      statusCode: status,
      timestamp: new Date().toISOString(),
      requestId: request.requestId,
      path: safeUrl,
      method: request.method,
      error: message,
      ...(code ? { code } : {}),
      ...(reconcileDetails ?? {}),
    };

    const line = `${request.method} ${safeUrl} ${status} requestId=${request.requestId ?? "unknown"} - ${message}`;
    if (status === HttpStatus.TOO_MANY_REQUESTS) {
      // A rate-limit answer is the limiter working, not a fault: not ERROR, and one WARN per client and
      // path per minute so a flood of 429s cannot flood the log (P4-NEW-10).
      if (this.shouldWarnRateLimited(request)) this.logger.warn(line);
      else this.logger.debug(line);
    } else {
      this.logger.error(line, exception instanceof Error ? exception.name : undefined);
    }

    if (status >= HttpStatus.INTERNAL_SERVER_ERROR) {
      try {
        Sentry.captureException(exception);
      } catch (sentryError) {
        this.logger.warn(
          `Failed to report exception to Sentry: ${sentryError instanceof Error ? sentryError.message : String(sentryError)}`,
        );
      }

      // Check for DB connection errors or unhandled application exceptions
      const errString = redactText(
        exception instanceof Error
          ? `${exception.name}: ${exception.message}\n${exception.stack ?? ""}`
          : String(exception),
      );
      const isDbError =
        errString.toLowerCase().includes("prisma") ||
        errString.toLowerCase().includes("database") ||
        errString.toLowerCase().includes("connection");

      const alertKey = isDbError ? "DATABASE_FAILURE" : "UNHANDLED_EXCEPTION";
      const subject = isDbError ? "Database Connection Failure" : `Unhandled Exception on ${request.method} ${safeUrl}`;
      const details = `Path: ${request.method} ${safeUrl}\nStatus Code: ${status}\nRequest ID: ${request.requestId ?? "N/A"}\nError Message: ${message}\n\nStack Trace:\n${errString}`;

      if (this.alertService) {
        void this.alertService.sendAlert(alertKey, subject, details);
      }
    }

    response.status(status).json(payload);
  }
}
