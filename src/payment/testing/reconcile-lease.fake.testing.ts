/**
 * In-memory ReconcileLeaseStore for unit tests (excluded from the build). It has its OWN clock (`db.now`), standing for the database
 * clock: tests move that clock to expire leases, and move Date.now (the application clock) independently to prove it does not matter.
 */
import type { LeaseHandle, ReconcileCursor, ReconcileLeaseStore } from "../reconcile-lease";

export interface FakeLeaseStore extends ReconcileLeaseStore {
  db: { now: number };
  state: { token: string | null; generation: number; until: number | null };
  checkpoints: Map<string, ReconcileCursor | null>;
  completed: Map<string, number>;
  calls: { acquire: number; renew: number; release: number; save: number };
  failNext: { acquire?: Error; renew?: Error; save?: Error };
}

export function makeLeaseStoreFake(startNow = Date.UTC(2026, 10, 14, 12, 0, 0)): FakeLeaseStore {
  const store: FakeLeaseStore = {
    db: { now: startNow },
    state: { token: null, generation: 0, until: null },
    checkpoints: new Map(),
    completed: new Map(),
    calls: { acquire: 0, renew: 0, release: 0, save: 0 },
    failNext: {},
    async acquire(token, ttlMs) {
      store.calls.acquire++;
      if (store.failNext.acquire) {
        const e = store.failNext.acquire;
        store.failNext.acquire = undefined;
        throw e;
      }
      if (store.state.until !== null && store.state.until >= store.db.now) return null;
      store.state = { token, generation: store.state.generation + 1, until: store.db.now + ttlMs };
      return { token, generation: store.state.generation };
    },
    async renew(h, ttlMs) {
      store.calls.renew++;
      if (store.failNext.renew) {
        const e = store.failNext.renew;
        store.failNext.renew = undefined;
        throw e;
      }
      if (!held(store, h)) return false;
      store.state.until = store.db.now + ttlMs;
      return true;
    },
    async release(h) {
      store.calls.release++;
      if (store.state.token === h.token && store.state.generation === h.generation)
        store.state = { ...store.state, token: null, until: null };
    },
    async loadCheckpoint(scope) {
      return store.checkpoints.get(scope) ?? null;
    },
    async saveCheckpoint(h, scope, cursor, ttlMs) {
      store.calls.save++;
      if (store.failNext.save) {
        const e = store.failNext.save;
        store.failNext.save = undefined;
        throw e;
      }
      if (!held(store, h)) return false;
      store.state.until = store.db.now + ttlMs;
      store.checkpoints.set(scope, cursor);
      if (cursor === null) store.completed.set(scope, store.db.now);
      return true;
    },
  };
  return store;
}

function held(store: FakeLeaseStore, h: LeaseHandle): boolean {
  return (
    store.state.token === h.token &&
    store.state.generation === h.generation &&
    store.state.until !== null &&
    store.state.until >= store.db.now
  );
}
