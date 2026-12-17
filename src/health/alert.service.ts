import { escapeHtml } from "../common/utils/html";
import { Injectable, Logger } from "@nestjs/common";
import { EmailService } from "../email/email.service";

@Injectable()
export class AlertService {
  private readonly logger = new Logger(AlertService.name);
  private readonly lastAlertTimestamps = new Map<string, number>();
  private readonly lastFailureTimestamps = new Map<string, number>();
  private readonly inFlight = new Set<string>();
  private readonly ALERT_COOLDOWN_MS = 15 * 60 * 1000; // 15 minutes, only after a SUCCESSFUL send
  /** A failed send must not look like a delivered alert; retry soon, but not on every health poll. */
  private readonly FAILURE_BACKOFF_MS = 60 * 1000;

  constructor(private readonly emailService: EmailService) {}

  async sendAlert(alertKey: string, subject: string, details: string): Promise<boolean> {
    const adminAlertEmail = process.env.ADMIN_ALERT_EMAIL?.trim();
    if (!adminAlertEmail) {
      this.logger.debug(`ADMIN_ALERT_EMAIL is not configured. Alert '${alertKey}' skipped.`);
      return false;
    }

    const now = Date.now();
    const lastSent = this.lastAlertTimestamps.get(alertKey) ?? 0;

    if (now - lastSent < this.ALERT_COOLDOWN_MS) {
      this.logger.warn(
        `Alert '${alertKey}' throttled. Cooldown in effect (last sent ${Math.round((now - lastSent) / 1000)}s ago).`,
      );
      return false;
    }

    const lastFailed = this.lastFailureTimestamps.get(alertKey) ?? 0;
    if (now - lastFailed < this.FAILURE_BACKOFF_MS || this.inFlight.has(alertKey)) {
      return false;
    }
    if (!this.emailService.isConfigured()) {
      // Nothing can be delivered: do NOT record a success cooldown (RIV-REV-061).
      this.logger.warn(`Alert '${alertKey}' not sent: no email provider is configured.`);
      return false;
    }
    this.inFlight.add(alertKey);

    const emailSubject = `[RIVÉ ALERT] ${subject}`;
    const html = `
      <div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
        <h2 style="color: #d9534f;">🚨 System Monitoring Alert</h2>
        <p><strong>Alert Type:</strong> ${escapeHtml(alertKey)}</p>
        <p><strong>Timestamp:</strong> ${new Date().toISOString()}</p>
        <hr style="border: 0; border-top: 1px solid #eee;" />
        <h3>Details:</h3>
        <pre style="background: #f8f9fa; padding: 15px; border-radius: 5px; white-space: pre-wrap;">${escapeHtml(details)}</pre>
        <p style="font-size: 12px; color: #777;">Note: Identical alerts are throttled to maximum 1 per 15 minutes.</p>
      </div>
    `;

    try {
      await this.emailService.sendEmail({
        to: adminAlertEmail,
        subject: emailSubject,
        html,
        text: `[RIVÉ ALERT] ${subject}\n\nAlert Type: ${alertKey}\nTimestamp: ${new Date().toISOString()}\n\nDetails:\n${details}`,
      });
      // The 15-minute cooldown starts only now that the email was really accepted by the provider.
      this.lastAlertTimestamps.set(alertKey, Date.now());
      this.lastFailureTimestamps.delete(alertKey);
      this.logger.log(`Alert '${alertKey}' email sent successfully to ${adminAlertEmail}`);
      return true;
    } catch (error) {
      this.lastFailureTimestamps.set(alertKey, Date.now());
      this.logger.error(
        `Failed to send alert email for '${alertKey}' to ${adminAlertEmail}`,
        error instanceof Error ? error.stack : String(error),
      );
      return false;
    } finally {
      this.inFlight.delete(alertKey);
    }
  }

  // Clear timestamp cache (useful for testing)
  resetCooldowns(): void {
    this.lastAlertTimestamps.clear();
    this.lastFailureTimestamps.clear();
    this.inFlight.clear();
  }
}
