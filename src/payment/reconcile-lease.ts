/**
 * The reconciliation lease: one run at a time across every instance, with fencing, and one checkpoint per scan scope.
 *
 * Design (campaign 2, N-2 / F-09 / N-5):
 *  - Time comes from the DATABASE clock (every comparison and every new expiry is computed inside the SQL statement), so two
 *    application instances with different clocks cannot disagree about who holds the lease.
 *  - Every acquisition bumps `lockGeneration`. renew / checkpoint / release are conditional on (lockToken, lockGeneration) AND on the
 *    lease not having expired: a worker that was too slow and was replaced gets `false` and must stop; it can neither extend, nor
 *    write a checkpoint over, nor release a lease that now belongs to someone else.
 *  - A checkpoint is written by the same statement that extends the lease, so progress is never recorded by a worker that lost the lease.
 */
import { PrismaService } from "../prisma/prisma.service";

export const RECONCILE_LOCK_ID = "paymob";

export interface LeaseHandle {
  token: string;
  generation: number;
}

export interface ReconcileCursor {
  createdAt: Date;
  id: string;
}

export interface ReconcileLeaseStore {
  /** null = someone else holds a live lease. Throws when the store cannot be used. */
  acquire(token: string, ttlMs: number): Promise<LeaseHandle | null>;
  /** false = the lease was lost (expired or taken over): the caller must stop. */
  renew(handle: LeaseHandle, ttlMs: number): Promise<boolean>;
  /** Releases only a lease that is still ours; never touches another worker's. */
  release(handle: LeaseHandle): Promise<void>;
  loadCheckpoint(scopeKey: string): Promise<ReconcileCursor | null>;
  /** Fenced: records the cursor (null = the scan reached its end) and extends the lease in one statement. false = lease lost. */
  saveCheckpoint(
    handle: LeaseHandle,
    scopeKey: string,
    cursor: ReconcileCursor | null,
    ttlMs: number,
  ): Promise<boolean>;
}

/** PostgreSQL implementation. All "now" values are the database's, in UTC (the columns are TIMESTAMP without time zone, written in UTC by Prisma). */
export class PrismaReconcileLeaseStore implements ReconcileLeaseStore {
  constructor(private readonly prisma: PrismaService) {}

  async acquire(token: string, ttlMs: number): Promise<LeaseHandle | null> {
    await this.prisma.$executeRaw`
      INSERT INTO "ReconciliationState" ("id", "updatedAt") VALUES (${RECONCILE_LOCK_ID}, timezone('UTC', now()))
      ON CONFLICT ("id") DO NOTHING`;
    const rows = await this.prisma.$queryRaw<Array<{ lockGeneration: number }>>`
      UPDATE "ReconciliationState"
         SET "lockToken" = ${token},
             "lockGeneration" = "lockGeneration" + 1,
             "lockedAt" = timezone('UTC', now()),
             "lockedUntil" = timezone('UTC', now()) + (${ttlMs}::int * interval '1 millisecond'),
             "updatedAt" = timezone('UTC', now())
       WHERE "id" = ${RECONCILE_LOCK_ID}
         AND ("lockedUntil" IS NULL OR "lockedUntil" < timezone('UTC', now()))
      RETURNING "lockGeneration"`;
    return rows.length === 1 ? { token, generation: Number(rows[0].lockGeneration) } : null;
  }

  async renew(handle: LeaseHandle, ttlMs: number): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<Array<{ ok: number }>>`
      UPDATE "ReconciliationState"
         SET "lockedUntil" = timezone('UTC', now()) + (${ttlMs}::int * interval '1 millisecond'),
             "updatedAt" = timezone('UTC', now())
       WHERE "id" = ${RECONCILE_LOCK_ID}
         AND "lockToken" = ${handle.token}
         AND "lockGeneration" = ${handle.generation}
         AND "lockedUntil" >= timezone('UTC', now())
      RETURNING 1 AS ok`;
    return rows.length === 1;
  }

  async release(handle: LeaseHandle): Promise<void> {
    await this.prisma.$executeRaw`
      UPDATE "ReconciliationState"
         SET "lockToken" = NULL, "lockedAt" = NULL, "lockedUntil" = NULL, "updatedAt" = timezone('UTC', now())
       WHERE "id" = ${RECONCILE_LOCK_ID}
         AND "lockToken" = ${handle.token}
         AND "lockGeneration" = ${handle.generation}`;
  }

  async loadCheckpoint(scopeKey: string): Promise<ReconcileCursor | null> {
    const row = await this.prisma.reconciliationCheckpoint.findUnique({ where: { scopeKey } });
    return row?.cursorCreatedAt && row.cursorId ? { createdAt: row.cursorCreatedAt, id: row.cursorId } : null;
  }

  async saveCheckpoint(
    handle: LeaseHandle,
    scopeKey: string,
    cursor: ReconcileCursor | null,
    ttlMs: number,
  ): Promise<boolean> {
    const at = cursor ? cursor.createdAt.toISOString().replace("Z", "") : null;
    const id = cursor ? cursor.id : null;
    const rows = await this.prisma.$queryRaw<Array<{ ok: number }>>`
      WITH lease AS (
        UPDATE "ReconciliationState"
           SET "lockedUntil" = timezone('UTC', now()) + (${ttlMs}::int * interval '1 millisecond'),
               "updatedAt" = timezone('UTC', now())
         WHERE "id" = ${RECONCILE_LOCK_ID}
           AND "lockToken" = ${handle.token}
           AND "lockGeneration" = ${handle.generation}
           AND "lockedUntil" >= timezone('UTC', now())
        RETURNING 1
      )
      INSERT INTO "ReconciliationCheckpoint" ("scopeKey", "cursorCreatedAt", "cursorId", "lastCompletedAt", "updatedAt")
      SELECT ${scopeKey}, ${at}::timestamp, ${id},
             CASE WHEN ${at}::timestamp IS NULL THEN timezone('UTC', now()) ELSE NULL END,
             timezone('UTC', now())
        FROM lease
      ON CONFLICT ("scopeKey") DO UPDATE
        SET "cursorCreatedAt" = EXCLUDED."cursorCreatedAt",
            "cursorId" = EXCLUDED."cursorId",
            "lastCompletedAt" = COALESCE(EXCLUDED."lastCompletedAt", "ReconciliationCheckpoint"."lastCompletedAt"),
            "updatedAt" = EXCLUDED."updatedAt"
      RETURNING 1 AS ok`;
    return rows.length === 1;
  }
}
