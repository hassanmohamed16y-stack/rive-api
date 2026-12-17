import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The HTTP status each refund error code is sent with, read from the service source itself. The Admin's refund tests
 * (rive-admin e2e/refunds.spec.ts, constant BACKEND_REFUND_ERRORS) mock exactly this table: if the service changes a status or a code,
 * this test fails and the Admin table must be changed with it. No database, no network.
 */
const STATUS_OF: Record<string, number> = { BadRequestException: 400, NotFoundException: 404, ConflictException: 409 };

/**
 * REFUND_OUTCOME_UNKNOWN is sent with TWO statuses, by design of the current code: 400 right after a fresh attempt whose outcome could not be
 * confirmed (markRefundUnknown), 409 when a later request meets the UNKNOWN attempt (replay of the same key, or a new refund of the order).
 * The Admin decides by code, so both reach the same screen.
 */
export const REFUND_ERROR_STATUS: Record<string, number[]> = {
  REFUND_FAILED: [400],
  REFUND_ALREADY_REFUNDED: [400],
  REFUND_PARTIAL_NOT_SUPPORTED: [400],
  REFUND_AMOUNT_MISMATCH: [400],
  REFUND_RETURN_ITEMS_INVALID: [400],
  REFUND_EXCEEDS_ORDER_TOTAL: [409],
  REFUND_RESOLUTION_UNVERIFIED: [400],
  REFUND_RESOLUTION_NOTE_REQUIRED: [400],
  REFUND_RESOLUTION_REFERENCE_REQUIRED: [400],
  REFUND_RESOLUTION_REFERENCE_CONFLICT: [400],
  REFUND_NOT_FOUND: [404],
  REFUND_IN_PROGRESS: [409],
  REFUND_OUTCOME_UNKNOWN: [400, 409],
  REFUND_KEY_REUSED: [409],
  REFUND_NOT_ALLOWED: [409],
  REFUND_NOT_RESOLVABLE: [409],
  REFUND_REFERENCE_IN_USE: [409],
};

describe("refund error codes: HTTP status per code (source of truth for the Admin mocks)", () => {
  const src = readFileSync(join(__dirname, "paymob.service.ts"), "utf8");
  const constants = Object.fromEntries(
    [...src.matchAll(/export const (REFUND_[A-Z_]+) = "([A-Z_]+)";/g)].map((m) => [m[1], m[2]]),
  );
  const found = new Map<string, Set<number>>();
  for (const m of src.matchAll(
    /new (BadRequestException|NotFoundException|ConflictException)\(\{([\s\S]{0,420}?)\}\)/g,
  )) {
    const c = /code:\s*(?:"([A-Z_]+)"|([A-Z_]+))/.exec(m[2]);
    if (!c) continue;
    const code = c[1] ?? constants[c[2]] ?? c[2];
    if (!code.startsWith("REFUND_")) continue;
    (found.get(code) ?? found.set(code, new Set()).get(code)!).add(STATUS_OF[m[1]]);
  }

  it("every refund code the service throws has exactly the documented status", () => {
    const actual = Object.fromEntries([...found].map(([k, v]) => [k, [...v].sort()]));
    const expected = REFUND_ERROR_STATUS;
    expect(actual).toEqual(expected);
  });
});
