import { uniqueViolationTargets } from "../common/utils/prisma-error";
import {
  BadGatewayException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { AgentEventsService } from "../agent-events/agent-events.service";
import { PrismaService } from "../prisma/prisma.service";
import { safeEqual } from "../common/utils/safe-equal";
import { maskPhoneNumber } from "./whatsapp-conversation.util";

/**
 * What happened to one outbound message, in terms the notification outbox can act on without guessing (campaign 2, F-04).
 *  - sent:    the provider answered 2xx WITH a message id (the only evidence of success)
 *  - retry:   safe to try again later (rate limit, provider 5xx, a failure that happened before anything could have been sent)
 *  - failed:  will not work as it is (rejected number, window closed, bad credentials ...): needs a person or a configuration fix
 *  - unknown: the request may have been delivered (timeout, connection cut, 2xx without an id): NEVER retried automatically
 */
export type DeliveryOutcome =
  | { outcome: "sent"; messageId: string }
  | { outcome: "retry"; reason: string; retryAfterMs?: number }
  | { outcome: "failed"; reason: string }
  | { outcome: "unknown"; reason: string };

export interface DeliveryRequest {
  to: string;
  messageType: string;
  /** Free text: only valid inside the customer's 24-hour window. */
  text?: string;
  /** An approved template: valid at any time. */
  template?: { name: string; language: string; bodyParams: string[] };
}

export const WHATSAPP_DELIVERY_TIMEOUT_MS = 10_000;
const SAFE_NETWORK_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]); // nothing was sent
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 130429, 131056]);

export interface WhatsAppProvider {
  sendMessage(
    to: string,
    body: string,
    messageType?: string,
  ): Promise<{
    success: boolean;
    messageId?: string;
    recordId?: string | null;
    persisted?: boolean;
  }>;
}

/** The parts of a Meta inbound message this service reads. Everything is optional: the payload comes from the network. */
interface WhatsAppInboundMessage {
  id?: unknown;
  from?: unknown;
  type?: string;
  timestamp?: unknown;
  text?: { body?: unknown };
}

@Injectable()
export class WhatsAppService implements WhatsAppProvider {
  private readonly logger = new Logger(WhatsAppService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly agentEvents?: AgentEventsService,
  ) {}

  private get credentials() {
    const accessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim() || process.env.WHATSAPP_TOKEN?.trim();
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    // No built-in default: a public, guessable verify token would let anyone pass the check.
    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN?.trim() || "";
    const isConfigured = Boolean(accessToken && phoneNumberId);

    return {
      accessToken,
      phoneNumberId,
      verifyToken,
      isConfigured,
    };
  }

  /**
   * Sends a WhatsApp message via Meta Cloud API and logs it in database.
   */
  async sendMessage(
    to: string,
    body: string,
    messageType = "text",
  ): Promise<{
    success: boolean;
    messageId?: string;
    recordId?: string | null;
    persisted?: boolean;
  }> {
    const { accessToken, phoneNumberId, isConfigured } = this.credentials;

    const cleanPhone = to.replace(/\+/g, "").trim();
    const maskedPhone = maskPhoneNumber(cleanPhone);

    if (!isConfigured) {
      this.logger.warn("WhatsApp API credentials are not configured.");
      throw new ServiceUnavailableException(
        "WhatsApp API credentials are not configured. Please set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.",
      );
    }

    const url = `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`;

    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "text",
          text: { preview_url: false, body },
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        let errCode: number | undefined;
        try {
          const parsed = JSON.parse(errorText);
          errCode = parsed?.error?.code;
        } catch {
          // non-JSON response
        }

        this.logger.error(
          `WhatsApp Cloud API error (${response.status}) sending to ${maskedPhone}: code ${errCode ?? "N/A"}`,
        );

        // The record of a failed send is a convenience: failing to write it must never hide the provider's answer.
        try {
          await this.prisma.whatsAppMessage.create({
            data: {
              recipient: cleanPhone,
              direction: "OUTBOUND",
              messageType,
              body,
              status: "FAILED",
              rawPayload: { code: errCode ?? null, status: response.status },
            },
          });
        } catch (persistError) {
          this.logger.error(
            `Could not record the failed WhatsApp send to ${maskedPhone}: ${persistError instanceof Error ? persistError.message : String(persistError)}`,
          );
        }

        if (errCode === 190) {
          throw new BadGatewayException("WhatsApp token needs renewal");
        }

        if (errCode === 131047) {
          throw new BadRequestException(
            "The 24-hour reply window has expired. WhatsApp only allows free-text replies within 24 hours of the customer's last message.",
          );
        }

        if ([4, 17, 32, 613, 80007, 130429].includes(errCode as number)) {
          throw new HttpException("Rate limit reached", HttpStatus.TOO_MANY_REQUESTS);
        }

        throw new BadGatewayException(`WhatsApp API request failed with status ${response.status}`);
      }

      // An unreadable 2xx body still means the provider accepted the request: report success without an id, never an error.
      const data = (await response.json().catch(() => ({}))) as {
        messages?: Array<{ id: string }>;
      };
      const messageId = data?.messages?.[0]?.id;

      // RIV-REV-011: from here on WhatsApp HAS the message. A failure to write our local copy must not turn this into an
      // error: the caller would retry and the customer would receive the message twice. The copy is retried once, then the
      // message id is logged so the row can be reconstructed, and the caller is told the truth (persisted: false).
      const record = await this.persistOutbound({
        messageId,
        recipient: cleanPhone,
        messageType,
        body,
        rawPayload: data,
      });
      this.logger.log(
        `WhatsApp message sent successfully to ${maskedPhone} (ID: ${messageId ?? "N/A"})${record ? "" : " [local copy NOT saved]"}`,
      );
      return {
        success: true,
        messageId,
        recordId: record?.id ?? null,
        persisted: Boolean(record),
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(`Failed to send WhatsApp message to ${maskedPhone}`, error);
      throw new BadGatewayException("Failed to send WhatsApp message due to network or configuration error");
    }
  }

  /**
   * Saves the local copy of a message the provider accepted. Idempotent on the provider's message id (a status webhook or a
   * retry may already have created it). Returns null, never throws, when the database stays unavailable.
   */
  private async persistOutbound(input: {
    messageId?: string;
    recipient: string;
    messageType: string;
    body: string;
    rawPayload: unknown;
  }): Promise<{ id: string } | null> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (input.messageId) {
          return await this.prisma.whatsAppMessage.upsert({
            where: { messageId: input.messageId },
            create: {
              messageId: input.messageId,
              recipient: input.recipient,
              direction: "OUTBOUND",
              messageType: input.messageType,
              body: input.body,
              status: "SENT",
              rawPayload: input.rawPayload as never,
            },
            update: {},
            select: { id: true },
          });
        }
        return await this.prisma.whatsAppMessage.create({
          data: {
            recipient: input.recipient,
            direction: "OUTBOUND",
            messageType: input.messageType,
            body: input.body,
            status: "SENT",
            rawPayload: input.rawPayload as never,
          },
          select: { id: true },
        });
      } catch (error) {
        this.logger.error(
          `Could not save the local copy of WhatsApp message ${input.messageId ?? "(no id)"} (attempt ${attempt}/2): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return null;
  }

  /**
   * One classified delivery attempt with a hard timeout (see DeliveryOutcome). Never throws for a provider or network problem and never
   * reports "sent" without a message id. Used by the notification outbox; the older sendMessage keeps its behaviour for the inbox.
   */
  async deliver(req: DeliveryRequest): Promise<DeliveryOutcome> {
    const { accessToken, phoneNumberId, isConfigured } = this.credentials;
    if (!isConfigured) return { outcome: "retry", reason: "NOT_CONFIGURED" };
    const cleanPhone = req.to.replace(/\+/g, "").trim();
    if (!/^\d{8,15}$/.test(cleanPhone)) return { outcome: "failed", reason: "INVALID_RECIPIENT" };
    const payload = req.template
      ? {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "template",
          template: {
            name: req.template.name,
            language: { code: req.template.language },
            components: [
              {
                type: "body",
                parameters: req.template.bodyParams.map((t) => ({
                  type: "text",
                  text: t,
                })),
              },
            ],
          },
        }
      : {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: cleanPhone,
          type: "text",
          text: { preview_url: false, body: req.text ?? "" },
        };

    let response: Response;
    try {
      response = await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(WHATSAPP_DELIVERY_TIMEOUT_MS),
      });
    } catch (error) {
      const code = (error as { cause?: { code?: string } })?.cause?.code;
      if (code && SAFE_NETWORK_CODES.has(code)) return { outcome: "retry", reason: `NETWORK_${code}` };
      // timeout, reset, abort: the request may have reached WhatsApp
      return {
        outcome: "unknown",
        reason:
          error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
            ? "TIMEOUT"
            : "NETWORK_AMBIGUOUS",
      };
    }

    if (response.ok) {
      let data: { messages?: Array<{ id?: string }> } | null = null;
      try {
        data = (await response.json()) as { messages?: Array<{ id?: string }> };
      } catch {
        data = null;
      }
      const messageId = data?.messages?.[0]?.id;
      if (!messageId) return { outcome: "unknown", reason: "NO_MESSAGE_ID" };
      try {
        await this.prisma.whatsAppMessage.create({
          data: {
            messageId,
            recipient: cleanPhone,
            direction: "OUTBOUND",
            messageType: req.messageType,
            body: req.text ?? `[template ${req.template?.name}]`,
            status: "SENT",
            rawPayload: data as never,
          },
        });
      } catch {
        // the message IS sent; only the inbox copy failed (for instance a repeated id): never turn a success into a retry
      }
      return { outcome: "sent", messageId };
    }

    let errCode: number | undefined;
    try {
      errCode = ((await response.json()) as { error?: { code?: number } })?.error?.code;
    } catch {
      errCode = undefined;
    }
    const status = response.status;
    if (status === 429 || (errCode !== undefined && RATE_LIMIT_CODES.has(errCode))) {
      const ra = Number(response.headers?.get?.("retry-after"));
      return {
        outcome: "retry",
        reason: "RATE_LIMITED",
        retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3_600_000) : undefined,
      };
    }
    if (status >= 500) return { outcome: "retry", reason: `PROVIDER_${status}` };
    if (status === 401 || errCode === 190) return { outcome: "failed", reason: "TOKEN_INVALID" };
    if (errCode === 131047) return { outcome: "failed", reason: "WINDOW_EXPIRED" };
    if (status === 403) return { outcome: "failed", reason: "FORBIDDEN" };
    return { outcome: "failed", reason: `REJECTED_${errCode ?? status}` };
  }

  async sendOrderConfirmation(to: string, orderNumber: string, totalAmount: string) {
    const text = `Thank you for your purchase from RIVÉ! Your order #${orderNumber} for total ${totalAmount} EGP has been received and is being processed.`;
    return this.sendMessage(to, text, "order_confirmation");
  }

  async sendOrderStatusUpdate(to: string, orderNumber: string, status: string) {
    const text = `Order Update: Your RIVÉ order #${orderNumber} is now ${status}.`;
    return this.sendMessage(to, text, "order_update");
  }

  async sendShippingNotification(to: string, orderNumber: string, trackingInfo?: string) {
    const text = `Great news! Your RIVÉ order #${orderNumber} has been shipped. ${trackingInfo ? `Tracking: ${trackingInfo}` : ""}`;
    return this.sendMessage(to, text, "shipping");
  }

  async sendDeliveryNotification(to: string, orderNumber: string) {
    const text = `Your RIVÉ order #${orderNumber} has been delivered. Enjoy your luxury items!`;
    return this.sendMessage(to, text, "delivery");
  }

  async sendCustomerSupportMessage(to: string, message: string) {
    return this.sendMessage(to, message, "support");
  }

  verifyWebhookChallenge(mode?: string, token?: string, challenge?: string): string {
    const { verifyToken } = this.credentials;
    if (mode === "subscribe" && verifyToken && safeEqual(token, verifyToken) && challenge) {
      this.logger.log("WhatsApp Webhook challenge verified successfully.");
      return challenge;
    }
    throw new BadRequestException("Invalid WhatsApp webhook verify token or mode");
  }

  /**
   * RIV-REV-006 / RIV-REV-007. One inbound message is stored AND its agent event is queued in ONE transaction, keyed by the
   * provider's message id (unique). So:
   *  - nothing is acknowledged to Meta unless the message is durably stored (a failure is a 5xx and Meta retries);
   *  - a duplicate or concurrent delivery loses the unique insert and is a no-op: the event is queued exactly once;
   *  - the event cannot be lost between "stored" and "queued" (they commit together).
   */
  private isInboxDuplicate(error: Prisma.PrismaClientKnownRequestError): boolean {
    return uniqueViolationTargets(error).some(
      (f) => f.includes("messageid") || f.includes("message_id") || f.includes("whatsappmessage"),
    );
  }

  private async ingestInbound(
    msg: WhatsAppInboundMessage | null | undefined,
  ): Promise<"stored" | "duplicate" | "skipped"> {
    const from = msg?.from;
    const messageId: unknown = msg?.id;
    if (typeof messageId !== "string" || !messageId || typeof from !== "string" || !from) {
      this.logger.warn("WhatsApp inbound message without an id or sender ignored");
      return "skipped";
    }
    const textBody = typeof msg.text?.body === "string" ? msg.text.body : "";
    const body = textBody || msg.type || "Media/Other";
    const isText = msg.type === "text" && typeof msg.text?.body === "string";
    const text = textBody;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.whatsAppMessage.create({
          data: {
            messageId,
            recipient: from,
            direction: "INBOUND",
            messageType: msg.type || "text",
            body,
            status: "RECEIVED",
            rawPayload: msg as unknown as Prisma.InputJsonValue,
          },
        });
        if (isText && this.agentEvents) {
          const sec = Number(msg.timestamp);
          await this.agentEvents.enqueue(
            tx as never,
            "whatsapp.inbound",
            {
              message_id: messageId,
              phone: String(from).replace(/\D/g, ""),
              text: text.slice(0, 1000),
              received_at:
                Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : new Date().toISOString(),
            },
            "backend",
            `evt_wa_in_${messageId}`,
          );
        }
      });
    } catch (error) {
      // Only a clash on the inbox row itself is a duplicate delivery. A unique violation raised by the outbox insert
      // (or anything else) rolled the whole transaction back and must surface as a failure so Meta redelivers.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        this.isInboxDuplicate(error)
      )
        return "duplicate";
      throw error;
    }
    if (isText) void this.agentEvents?.kick();
    return "stored";
  }

  async handleWebhookPayload(payload: any) {
    this.logger.log("Received WhatsApp Webhook event payload");
    // Every message / status is attempted even when another one fails; the failures are reported at the end as a 5xx so
    // Meta redelivers (RIV-REV-006). Re-processing is safe: stored messages are skipped, status updates are idempotent.
    let failures = 0;
    try {
      // Meta may batch several entries / changes in one delivery: handle every one of them.
      const values: any[] = [];
      for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
        for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
          if (change?.value) values.push(change.value);
        }
      }
      for (const value of values) {
        const messages = value?.messages;

        if (messages && Array.isArray(messages)) {
          for (const msg of messages) {
            try {
              await this.ingestInbound(msg);
            } catch (error) {
              failures++;
              this.logger.error(
                `WhatsApp inbound message ${typeof msg?.id === "string" ? msg.id : "(no id)"} not stored`,
                error instanceof Error ? error.stack : String(error),
              );
            }
          }
        }

        const statuses = value?.statuses;
        if (statuses && Array.isArray(statuses)) {
          for (const st of statuses) {
            try {
              if (st.id) {
                const isFailed = st.status?.toLowerCase() === "failed" || Boolean(st.errors?.length);
                const firstErr = Array.isArray(st.errors) ? st.errors[0] : null;

                if (isFailed && firstErr) {
                  const errorObj = {
                    code: firstErr.code ?? null,
                    title: firstErr.title ?? firstErr.message ?? "Failed",
                  };

                  const existingMessages = await this.prisma.whatsAppMessage.findMany({
                    where: { messageId: st.id },
                  });

                  for (const existingMsg of existingMessages) {
                    const currentPayload =
                      typeof existingMsg.rawPayload === "object" && existingMsg.rawPayload !== null
                        ? existingMsg.rawPayload
                        : {};
                    await this.prisma.whatsAppMessage.update({
                      where: { id: existingMsg.id },
                      data: {
                        status: st.status?.toUpperCase() ?? "FAILED",
                        rawPayload: {
                          ...(currentPayload as object),
                          error: errorObj,
                        },
                      },
                    });
                  }
                } else {
                  await this.prisma.whatsAppMessage.updateMany({
                    where: { messageId: st.id },
                    data: { status: st.status?.toUpperCase() ?? "UPDATED" },
                  });
                }
              }
            } catch (error) {
              failures++;
              this.logger.error(
                `WhatsApp status update for ${typeof st?.id === "string" ? st.id : "(no id)"} failed`,
                error instanceof Error ? error.stack : String(error),
              );
            }
          }
        }
      }
    } catch (error) {
      this.logger.error("Error processing WhatsApp webhook", error);
      throw new ServiceUnavailableException("WhatsApp webhook could not be processed; please retry");
    }
    if (failures > 0) {
      // A non-2xx answer is what makes Meta redeliver the batch. Replying 200 here would lose the messages for good.
      throw new ServiceUnavailableException("WhatsApp webhook partly processed; please retry");
    }
    return { success: true };
  }

  async sendTestMessage(recipientPhoneNumber: string, customMessage?: string) {
    const { isConfigured } = this.credentials;
    if (!isConfigured) {
      this.logger.warn("WhatsApp test requested but credentials are not configured.");
      throw new ServiceUnavailableException(
        "WhatsApp API credentials are not configured. Please set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.",
      );
    }
    const messageText = customMessage || "This is a test message from RIVÉ luxury store backend.";
    return this.sendMessage(recipientPhoneNumber, messageText, "test");
  }
}
