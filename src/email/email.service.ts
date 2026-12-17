import { escapeHtml } from "../common/utils/html";
import { getFirstOrigin } from "../common/utils/origin";
import { Injectable, Logger } from "@nestjs/common";

/** Shared outbound-HTTP budget for transactional providers (email/WhatsApp/health). */
export const EMAIL_REQUEST_TIMEOUT_MS = 10_000;

export interface SendEmailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
  /** Stable key: the provider de-duplicates a retried request with the same key (RIV-REV-062/073). */
  idempotencyKey?: string;
}

/** The provider ANSWERED with a failure (so the mail was not accepted); other errors are ambiguous (timeout, cut connection). */
export class EmailProviderError extends Error {
  constructor(readonly status: number) {
    super(`Email provider request failed with status ${status}`);
    this.name = "EmailProviderError";
  }
}

/**
 * Thin wrapper around the Resend HTTP API (https://resend.com/docs/api-reference/emails/send-email).
 * Uses the platform `fetch` (available on Node 18+) instead of an SDK dependency.
 *
 * In every test run this service must be mocked (see auth.service.spec.ts / auth.controller e2e
 * specs) so that `npm test` never performs a real HTTP request.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly apiKey = process.env.EMAIL_PROVIDER_API_KEY;
  private readonly fromAddress = process.env.EMAIL_FROM_ADDRESS ?? "no-reply@example.com";
  private readonly apiUrl = process.env.EMAIL_PROVIDER_API_URL ?? "https://api.resend.com/emails";

  /** False when no provider key is set, i.e. sendEmail() would silently skip the send. */
  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async sendEmail(options: SendEmailOptions): Promise<void> {
    if (!this.apiKey) {
      // Local development/test environments may not have an email provider configured.
      // Log instead of throwing so the calling flow (register/forgot-password/etc.) still succeeds.
      // No recipient address in logs (PII, P2-D-003): the subject alone says which flow was skipped.
      this.logger.warn(
        `EMAIL_PROVIDER_API_KEY is not set; email NOT sent (subject: "${options.subject}"). Set it, or users will never receive reset/verification mail.`,
      );
      return;
    }

    // A hung provider must not hold request handlers / workers open (RIV-REV-062).
    const response = await fetch(this.apiUrl, {
      method: "POST",
      signal: AbortSignal.timeout(EMAIL_REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: "Bearer " + this.apiKey,
        "Content-Type": "application/json",
        ...(options.idempotencyKey ? { "Idempotency-Key": options.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: this.fromAddress,
        to: [options.to],
        subject: options.subject,
        html: options.html,
        ...(options.text ? { text: options.text } : {}),
      }),
    });

    if (!response.ok) {
      // Neither the recipient nor the provider body is logged: both can contain the address (P2-D-003 / P2b-S3-014).
      this.logger.error(`Failed to send email: provider status ${response.status}`);
      throw new EmailProviderError(response.status);
    }
  }

  async sendPasswordResetEmail(to: string, resetToken: string): Promise<void> {
    // The link points at the dashboard from configuration, never at a host taken from the request (host-header poisoning).
    const admin = getFirstOrigin(process.env.ADMIN_FRONTEND_URL, "");
    const link = admin ? `${admin}/reset-password?token=${encodeURIComponent(resetToken)}` : "";
    const token = escapeHtml(resetToken);
    await this.sendEmail({
      to,
      subject: "استعادة كلمة مرور RIVÉ",
      html: emailShell(
        `<p>طلبنا استعادة كلمة المرور لحسابك.</p>` +
          (link
            ? `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:12px 22px;background:#5A3E2B;color:#fff;border-radius:999px;text-decoration:none">اختاري كلمة مرور جديدة</a></p>`
            : "") +
          `<p>أو استخدمي الرمز ده (صالح لمدة ساعة واحدة):<br><strong dir="ltr" style="font-size:16px;word-break:break-all">${token}</strong></p>` +
          `<p style="color:#8A7768;font-size:13px">لو ماطلبتيش ده، تجاهلي الرسالة؛ كلمة المرور الحالية ما اتغيرتش.</p>`,
      ),
      text: `طلبنا استعادة كلمة المرور لحسابك.\n${link ? `الرابط: ${link}\n` : ""}الرمز (صالح ساعة): ${resetToken}\nلو ماطلبتيش ده، تجاهلي الرسالة.`,
    });
  }

  async sendEmailVerificationEmail(to: string, verificationToken: string): Promise<void> {
    await this.sendEmail({
      to,
      subject: "تأكيد بريدك الإلكتروني في RIVÉ",
      html: emailShell(
        `<p>استخدمي الرمز ده لتأكيد بريدك الإلكتروني:</p><p><strong dir="ltr" style="font-size:16px;word-break:break-all">${escapeHtml(verificationToken)}</strong></p>`,
      ),
      text: `استخدمي الرمز ده لتأكيد بريدك الإلكتروني: ${verificationToken}`,
    });
  }
}

/** Shared RTL, mobile-friendly wrapper for the system e-mails (inline styles only: mail clients drop <style>). */
function emailShell(body: string): string {
  return (
    `<div dir="rtl" style="max-width:560px;margin:0 auto;padding:20px;font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.8;color:#3b2a20">` +
    `<p style="font-size:20px;letter-spacing:2px;color:#5A3E2B;margin:0 0 12px">RIVÉ</p>${body}</div>`
  );
}
