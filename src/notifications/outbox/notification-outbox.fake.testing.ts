/** In-memory NotificationOutboxStore for unit tests (excluded from the build); its own clock stands for the database clock. */
import type {
  ClaimedOutboxRow,
  NotificationOutboxStore,
  OutboxOutcome,
  OutboxStatus,
} from "./notification-outbox.store";

export interface FakeRow {
  id: string;
  orderId: string;
  type: string;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: number;
  leaseToken: string | null;
  leaseUntil: number | null;
  lastError: string | null;
  providerMessageId: string | null;
  sentAs: string | null;
}

export interface FakeOutboxStore extends NotificationOutboxStore {
  db: { now: number };
  rows: Map<string, FakeRow>;
  add(orderId: string, type?: string, over?: Partial<FakeRow>): FakeRow;
}

export function makeOutboxStoreFake(startNow = Date.UTC(2026, 10, 15, 12, 0, 0)): FakeOutboxStore {
  const store: FakeOutboxStore = {
    db: { now: startNow },
    rows: new Map(),
    add(orderId, type = "payment_verified_late", over = {}) {
      const key = `${orderId}:${type}`;
      const existing = [...store.rows.values()].find((r) => r.orderId === orderId && r.type === type);
      if (existing) return existing; // the unique (orderId, type) index
      const row: FakeRow = {
        id: `ob_${key}`,
        orderId,
        type,
        status: "PENDING",
        attempts: 0,
        nextAttemptAt: store.db.now,
        leaseToken: null,
        leaseUntil: null,
        lastError: null,
        providerMessageId: null,
        sentAs: null,
        ...over,
      };
      store.rows.set(row.id, row);
      return row;
    },
    async expireStuck() {
      let n = 0;
      for (const r of store.rows.values()) {
        if (r.status === "SENDING" && r.leaseUntil !== null && r.leaseUntil < store.db.now) {
          Object.assign(r, { status: "UNKNOWN", lastError: "LEASE_EXPIRED", leaseToken: null, leaseUntil: null });
          n++;
        }
      }
      return n;
    },
    async claimDue(limit, leaseMs, token) {
      const due = [...store.rows.values()]
        .filter((r) => r.status === "PENDING" && r.nextAttemptAt <= store.db.now)
        .sort((a, b) => a.nextAttemptAt - b.nextAttemptAt)
        .slice(0, limit);
      return due.map((r) => {
        Object.assign(r, {
          status: "SENDING",
          attempts: r.attempts + 1,
          leaseToken: token,
          leaseUntil: store.db.now + leaseMs,
        });
        return {
          id: r.id,
          orderId: r.orderId,
          type: r.type,
          attempts: r.attempts,
          leaseToken: token,
        } as ClaimedOutboxRow;
      });
    },
    async complete(row, outcome: OutboxOutcome) {
      const r = store.rows.get(row.id);
      if (!r || r.leaseToken !== row.leaseToken || r.status !== "SENDING") return false;
      if (outcome.status === "SENT")
        Object.assign(r, {
          status: "SENT",
          providerMessageId: outcome.providerMessageId,
          sentAs: outcome.sentAs,
          lastError: null,
          leaseToken: null,
          leaseUntil: null,
        });
      else if (outcome.status === "PENDING")
        Object.assign(r, {
          status: "PENDING",
          lastError: outcome.lastError,
          nextAttemptAt: store.db.now + outcome.retryInMs,
          leaseToken: null,
          leaseUntil: null,
        });
      else
        Object.assign(r, { status: outcome.status, lastError: outcome.lastError, leaseToken: null, leaseUntil: null });
      return true;
    },
  };
  return store;
}
