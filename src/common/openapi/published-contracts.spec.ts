/**
 * The contracts this Backend PUBLISHES for the other repositories (contracts/). Checked here, in the Backend's own CI, where the source of
 * truth lives: every artifact matches its manifest hash, the route contract is exactly what the generator produces from the current
 * controllers and DTOs, and the semantics contract says what the code and openapi.json say. A consumer copy can then be verified by hash.
 */
import { execFileSync } from "child_process";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { RefundStatus, NotificationOutboxStatus } from "../../generated/prisma/client";
import {
  PAYMOB_AUTH_FAILED,
  RECONCILE_ALREADY_RUNNING,
  RECONCILE_CURSOR_INVALID,
  RECONCILE_LOCK_UNAVAILABLE,
  REFUND_PARTIAL_NOT_SUPPORTED,
} from "../../payment/paymob.service";

const root = path.join(__dirname, "../../..");
const read = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
const manifest = JSON.parse(read("contracts/MANIFEST.json")).contracts as Record<
  string,
  { version: number; sha256: string }
>;
const sem = JSON.parse(read("contracts/admin-semantics.contract.json"));
const openapi = JSON.parse(read("openapi.json"));
const props = (schema: string) => Object.keys(openapi.components.schemas[schema].properties).sort();

describe("published contracts", () => {
  it("P-01 every artifact in contracts/ is in the manifest with its real sha256 and a version", () => {
    const files = fs
      .readdirSync(path.join(root, "contracts"))
      .filter((f) => f.endsWith(".contract.json"))
      .sort();
    expect(Object.keys(manifest).sort()).toEqual(files);
    for (const f of files) {
      expect(manifest[f].sha256).toBe(
        createHash("sha256")
          .update(fs.readFileSync(path.join(root, "contracts", f)))
          .digest("hex"),
      );
      expect(Number.isInteger(manifest[f].version) && manifest[f].version >= 1).toBe(true);
    }
  });

  it("P-02 api-routes.contract.json is exactly what the generator produces from the current source (never stale)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rive-routes-"));
    try {
      const out = path.join(dir, "c.json");
      execFileSync(process.execPath, [path.join(root, "scripts/generate-api-contract.cjs"), root, "--out", out], {
        stdio: "pipe",
      });
      expect(fs.readFileSync(out, "utf8")).toBe(read("contracts/api-routes.contract.json")); // run `npm run export:contracts`, bump the manifest
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("P-03 reconciliation semantics equal the response DTOs in openapi.json and the code's error codes", () => {
    expect([...sem.reconciliation.responseFields].sort()).toEqual(props("ReconcileResponseDto"));
    expect([...sem.reconciliation.scanFields].sort()).toEqual(props("ReconcileScanDto"));
    expect([...sem.reconciliation.refundRecoveryFields].sort()).toEqual(props("RefundRecoveryDto"));
    expect(sem.reconciliation.stoppedReasons).toEqual(
      openapi.components.schemas.ReconcileScanDto.properties.stoppedReason.enum,
    );
    expect(sem.reconciliation.phases.paymob).toEqual(
      openapi.components.schemas.ReconcilePhasesDto.properties.paymob.enum,
    );
    expect(sem.reconciliation.errors).toEqual({
      "400": [RECONCILE_CURSOR_INVALID],
      "409": [RECONCILE_ALREADY_RUNNING],
      "502": [PAYMOB_AUTH_FAILED],
      "503": [RECONCILE_LOCK_UNAVAILABLE],
    });
    for (const p of ["/api/v1/payments/reconcile", "/api/v1/internal/reconcile-paymob"]) {
      expect(
        openapi.paths[p].post.parameters
          .filter((x: { in: string }) => x.in === "query")
          .map((x: { name: string }) => x.name)
          .sort(),
      ).toEqual([...sem.reconciliation.query].sort());
    }
    for (const k of sem.reconciliation.partialErrorFields) expect(props("ReconcilePartialErrorDto")).toContain(k);
  });

  it("P-04 refund and outbox states equal the database enums; outbox error codes exist in the service", () => {
    expect(sem.refunds.statuses).toEqual(Object.values(RefundStatus));
    expect(sem.refunds.partialRefundCode).toBe(REFUND_PARTIAL_NOT_SUPPORTED);
    expect(sem.notificationOutbox.statuses).toEqual(Object.values(NotificationOutboxStatus));
    const service = read("src/notifications/outbox/notification-outbox.service.ts");
    for (const code of sem.notificationOutbox.errors) expect(service).toContain(`"${code}"`);
    for (const f of sem.notificationOutbox.rowFields) expect(service).toMatch(new RegExp(`\\b${f}: `));
    const routes = Object.keys(JSON.parse(read("contracts/api-routes.contract.json")));
    for (const r of [...sem.notificationOutbox.routes, ...sem.reconciliation.routes]) expect(routes).toContain(r);
  });
});
