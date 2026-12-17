/**
 * Storage of the notification outbox with a lease and a fence (campaign 2, F-04 / N-6).
 *  - "now" is the DATABASE clock (UTC), computed inside each statement.
 *  - A worker claims rows with FOR UPDATE SKIP LOCKED (two workers never get the same row) and writes every outcome conditionally on
 *    (id, leaseToken, status SENDING): a worker whose lease expired and whose row was moved on cannot overwrite the newer state.
 *  - A row whose lease expired while SENDING is moved to UNKNOWN, never back to PENDING: the provider may have delivered it.
 */
import { PrismaService } from "../../prisma/prisma.service";

export type OutboxStatus = "PENDING" | "SENDING" | "SENT" | "FAILED" | "UNKNOWN";

export interface ClaimedOutboxRow {
  id: string;
  orderId: string;
  type: string;
  attempts: number;
  leaseToken: string;
}

export type OutboxOutcome =
  | { status: "SENT"; providerMessageId: string; sentAs: "free_text" | "template" }
  | { status: "PENDING"; retryInMs: number; lastError: string }
  | { status: "FAILED"; lastError: string }
  | { status: "UNKNOWN"; lastError: string };

export interface NotificationOutboxStore {
  /** SENDING rows whose lease expired -> UNKNOWN (LEASE_EXPIRED). Returns how many. */
  expireStuck(): Promise<number>;
  claimDue(limit: number, leaseMs: number, token: string): Promise<ClaimedOutboxRow[]>;
  /** Fenced: false = the row is no longer ours (lease expired and moved on). */
  complete(row: ClaimedOutboxRow, outcome: OutboxOutcome): Promise<boolean>;
}

export class PrismaNotificationOutboxStore implements NotificationOutboxStore {
  constructor(private readonly prisma: PrismaService) {}

  async expireStuck(): Promise<number> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE "NotificationOutbox"
         SET "status" = 'UNKNOWN'::"NotificationOutboxStatus", "lastError" = 'LEASE_EXPIRED',
             "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = timezone('UTC', now())
       WHERE "status" = 'SENDING'::"NotificationOutboxStatus" AND "leaseUntil" < timezone('UTC', now())
      RETURNING "id"`;
    return rows.length;
  }

  async claimDue(limit: number, leaseMs: number, token: string): Promise<ClaimedOutboxRow[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string; orderId: string; type: string; attempts: number }>>`
      WITH due AS (
        SELECT "id" FROM "NotificationOutbox"
         WHERE "status" = 'PENDING'::"NotificationOutboxStatus" AND "nextAttemptAt" <= timezone('UTC', now())
         ORDER BY "nextAttemptAt" ASC, "id" ASC
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED
      )
      UPDATE "NotificationOutbox" o
         SET "status" = 'SENDING'::"NotificationOutboxStatus",
             "attempts" = o."attempts" + 1,
             "leaseToken" = ${token},
             "leaseUntil" = timezone('UTC', now()) + (${leaseMs}::int * interval '1 millisecond'),
             "updatedAt" = timezone('UTC', now())
        FROM due
       WHERE o."id" = due."id"
      RETURNING o."id", o."orderId", o."type", o."attempts"`;
    return rows.map((r) => ({
      id: r.id,
      orderId: r.orderId,
      type: r.type,
      attempts: Number(r.attempts),
      leaseToken: token,
    }));
  }

  async complete(row: ClaimedOutboxRow, outcome: OutboxOutcome): Promise<boolean> {
    let rows: Array<{ id: string }>;
    if (outcome.status === "SENT") {
      rows = await this.prisma.$queryRaw`
        UPDATE "NotificationOutbox"
           SET "status" = 'SENT'::"NotificationOutboxStatus", "providerMessageId" = ${outcome.providerMessageId}, "sentAs" = ${outcome.sentAs},
               "sentAt" = timezone('UTC', now()), "lastError" = NULL, "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = timezone('UTC', now())
         WHERE "id" = ${row.id} AND "leaseToken" = ${row.leaseToken} AND "status" = 'SENDING'::"NotificationOutboxStatus"
        RETURNING "id"`;
    } else if (outcome.status === "PENDING") {
      rows = await this.prisma.$queryRaw`
        UPDATE "NotificationOutbox"
           SET "status" = 'PENDING'::"NotificationOutboxStatus", "lastError" = ${outcome.lastError},
               "nextAttemptAt" = timezone('UTC', now()) + (${Math.max(0, Math.floor(outcome.retryInMs))}::int * interval '1 millisecond'),
               "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = timezone('UTC', now())
         WHERE "id" = ${row.id} AND "leaseToken" = ${row.leaseToken} AND "status" = 'SENDING'::"NotificationOutboxStatus"
        RETURNING "id"`;
    } else {
      rows = await this.prisma.$queryRaw`
        UPDATE "NotificationOutbox"
           SET "status" = ${outcome.status}::"NotificationOutboxStatus", "lastError" = ${outcome.lastError},
               "leaseToken" = NULL, "leaseUntil" = NULL, "updatedAt" = timezone('UTC', now())
         WHERE "id" = ${row.id} AND "leaseToken" = ${row.leaseToken} AND "status" = 'SENDING'::"NotificationOutboxStatus"
        RETURNING "id"`;
    }
    return rows.length === 1;
  }
}
