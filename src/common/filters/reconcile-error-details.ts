import { HttpException } from "@nestjs/common";

/**
 * Safe details of a failed Paymob reconciliation (HTTP 502 / 503) that the global HttpExceptionFilter may send.
 *
 * Why this exists: the filter builds a fixed body and never copies an exception's own response, so the
 * dashboard could not see that the refund recovery ran when the Paymob check failed. Passing the whole
 * response through would leak whatever any exception puts in it, so this is a closed channel instead:
 *  - only PaymobService.reconcilePayments attaches details (attachReconcileDetails), under a private Symbol;
 *    an exception that merely has a field called `phases` in its response body is never read;
 *  - only four fields exist, each rebuilt from validated values (unknown keys, wrong types and oversized
 *    values are dropped, a field that fails validation is left out, nothing is invented);
 *  - the filter sends them only with a 502 / 503 status and never changes that status.
 */
export const RECONCILE_ERROR_DETAILS = Symbol("rive.reconcileErrorDetails");

export const RECONCILE_DETAILS_STATUSES: readonly number[] = [502, 503];

export interface SafeReconcileDetails {
  phases?: { paymob: "ok" | "failed" | "not_configured"; refundRecovery: "ok" | "failed" };
  complete?: boolean;
  /** null = the recovery itself failed (never an empty or zero result) */
  refundRecovery?: { released: number; markedUnknown: number; failed?: number; hasMore?: boolean } | null;
  /** null = the list could not be read (never "none") */
  unconfirmedRefunds?: Array<{
    orderId: string;
    orderNumber: string;
    lastEntry: string;
    at: string;
    refundId?: string;
    status?: string;
  }> | null;
}

const MAX_UNCONFIRMED = 2000;
const MAX_TEXT = 128;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT;

function cleanPhases(v: unknown): SafeReconcileDetails["phases"] | undefined {
  if (!isRecord(v)) return undefined;
  const paymob = v.paymob;
  const recovery = v.refundRecovery;
  if (paymob !== "ok" && paymob !== "failed" && paymob !== "not_configured") return undefined;
  if (recovery !== "ok" && recovery !== "failed") return undefined;
  return { paymob, refundRecovery: recovery };
}

function cleanRecovery(v: unknown): SafeReconcileDetails["refundRecovery"] | undefined {
  if (v === null) return null;
  if (!isRecord(v) || !count(v.released) || !count(v.markedUnknown)) return undefined;
  const out: { released: number; markedUnknown: number; failed?: number; hasMore?: boolean } = {
    released: v.released,
    markedUnknown: v.markedUnknown,
  };
  if (count(v.failed)) out.failed = v.failed;
  if (typeof v.hasMore === "boolean") out.hasMore = v.hasMore;
  return out;
}

function cleanUnconfirmed(v: unknown): SafeReconcileDetails["unconfirmedRefunds"] | undefined {
  if (v === null) return null;
  if (!Array.isArray(v) || v.length > MAX_UNCONFIRMED) return undefined;
  const out: NonNullable<SafeReconcileDetails["unconfirmedRefunds"]> = [];
  for (const item of v) {
    if (!isRecord(item) || !text(item.orderId) || !text(item.orderNumber) || !text(item.lastEntry)) return undefined;
    const at =
      item.at instanceof Date ? (Number.isNaN(item.at.getTime()) ? undefined : item.at.toISOString()) : item.at;
    if (typeof at !== "string" || at.length === 0 || at.length > 40) return undefined;
    if (item.refundId !== undefined && !text(item.refundId)) return undefined;
    if (item.status !== undefined && !text(item.status)) return undefined;
    out.push({
      orderId: item.orderId,
      orderNumber: item.orderNumber,
      lastEntry: item.lastEntry,
      at,
      ...(item.refundId !== undefined ? { refundId: item.refundId } : {}),
      ...(item.status !== undefined ? { status: item.status } : {}),
    });
  }
  return out;
}

/** The four allowed fields, each only if present AND valid. Anything else in `raw` is ignored. */
export function sanitizeReconcileDetails(raw: unknown): SafeReconcileDetails {
  if (!isRecord(raw)) return {};
  const out: SafeReconcileDetails = {};
  const phases = "phases" in raw ? cleanPhases(raw.phases) : undefined;
  if (phases) out.phases = phases;
  if ("complete" in raw && typeof raw.complete === "boolean") out.complete = raw.complete;
  const recovery = "refundRecovery" in raw ? cleanRecovery(raw.refundRecovery) : undefined;
  if (recovery !== undefined) out.refundRecovery = recovery;
  const unconfirmed = "unconfirmedRefunds" in raw ? cleanUnconfirmed(raw.unconfirmedRefunds) : undefined;
  if (unconfirmed !== undefined) out.unconfirmedRefunds = unconfirmed;
  return out;
}

/** Marks an exception as a reconciliation failure that may send these details. Non-enumerable, never serialised. */
export function attachReconcileDetails<T extends HttpException>(exception: T, details: unknown): T {
  Object.defineProperty(exception, RECONCILE_ERROR_DETAILS, {
    value: sanitizeReconcileDetails(details),
    enumerable: false,
    writable: false,
    configurable: false,
  });
  return exception;
}

/** What the filter may add to the body: only for a marked exception with a 502 / 503 status. */
export function readReconcileDetails(exception: unknown, status: number): SafeReconcileDetails | undefined {
  if (!(exception instanceof HttpException) || !RECONCILE_DETAILS_STATUSES.includes(status)) return undefined;
  const marked = (exception as unknown as Record<symbol, unknown>)[RECONCILE_ERROR_DETAILS];
  return isRecord(marked) ? sanitizeReconcileDetails(marked) : undefined;
}
