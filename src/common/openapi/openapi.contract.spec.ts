/**
 * F-02: openapi.json must describe the code as it is. This test rebuilds the document from the real controllers and DTOs (no database,
 * no network) and fails when the committed file differs; the fix is `npm run export:openapi` and committing the result.
 * The second block checks the facts that were wrong when the file went stale, straight from the committed document.
 */
import * as fs from "fs";
import * as path from "path";
import { PRODUCT_SORT_FIELDS, SORT_ORDERS } from "../../products/product-sort";
import { buildOpenApiDocument } from "./openapi-document.testing";

const committedPath = path.join(__dirname, "../../../openapi.json");
const committed = JSON.parse(fs.readFileSync(committedPath, "utf8"));

describe("openapi.json (F-02)", () => {
  jest.setTimeout(120_000);

  it("O-01 equals the document generated from the current controllers and DTOs", async () => {
    const generated = await buildOpenApiDocument();
    // Show which operations differ first: a readable failure instead of a 13 000 line diff.
    const ops = (d: any) =>
      Object.entries(d.paths)
        .flatMap(([p, v]: [string, any]) => Object.keys(v).map((m) => `${m.toUpperCase()} ${p}`))
        .sort();
    expect(ops(committed)).toEqual(ops(generated));
    expect(Object.keys(committed.components.schemas).sort()).toEqual(
      Object.keys(generated.components!.schemas!).sort(),
    );
    expect(committed).toEqual(generated); // run `npm run export:openapi` and commit openapi.json
  });

  const op = (method: string, p: string) => committed.paths[p]?.[method];
  const text = (v: unknown) => JSON.stringify(v);

  it("O-02 product sorting: sortBy / sortOrder enums are exactly the code's allowlists", () => {
    const params = op("get", "/api/v1/products").parameters as Array<{ name: string; schema: { enum?: string[] } }>;
    expect(params.find((p) => p.name === "sortBy")!.schema.enum).toEqual([...PRODUCT_SORT_FIELDS]);
    expect(params.find((p) => p.name === "sortOrder")!.schema.enum).toEqual([...SORT_ORDERS]);
  });

  it("O-03 creating an order documents the 409 IDEMPOTENCY_KEY_CONFLICT and the card-unavailable 400", () => {
    const create = op("post", "/api/v1/orders");
    expect(create.responses["409"].description).toContain("IDEMPOTENCY_KEY_CONFLICT");
    expect(create.responses["400"].description).toContain("CARD_PAYMENT_UNAVAILABLE");
  });

  it("O-04 refunds: no document claims a partial refund works; the refund routes say only the full amount is accepted", () => {
    const refundRoutes = Object.keys(committed.paths).filter((p) => /refund$/.test(p));
    expect(refundRoutes.length).toBeGreaterThanOrEqual(2);
    for (const p of refundRoutes) {
      const post = op("post", p);
      expect(text(post)).toContain("REFUND_PARTIAL_NOT_SUPPORTED");
    }
    expect(JSON.stringify(committed)).not.toMatch(/Optional partial amount to refund/i);
    const dto = committed.components.schemas.RefundPaymentDto.properties.amount;
    expect(dto.description).toContain("REFUND_PARTIAL_NOT_SUPPORTED");
    expect(dto.description).not.toMatch(/partial amount to refund/i);
  });

  it("O-05 refund lifecycle states are documented exactly as the database enum", () => {
    const status = committed.components.schemas.RefundResultDto.properties.status;
    expect(status.enum).toEqual(["PENDING", "PROCESSING", "CONFIRMED", "FAILED", "UNKNOWN"]);
    const prisma = fs.readFileSync(path.join(__dirname, "../../../prisma/schema.prisma"), "utf8");
    const enumBody = /enum RefundStatus \{([^}]*)\}/.exec(prisma)![1].split(/\s+/).filter(Boolean);
    expect(status.enum).toEqual(enumBody);
  });

  it("O-06 UNKNOWN resolution: the route, its request enum and its result are documented", () => {
    const resolve = Object.keys(committed.paths).filter((p) => p.endsWith("/refunds/{refundId}/resolve"));
    expect(resolve.length).toBeGreaterThanOrEqual(1);
    const post = op("post", resolve[0]);
    expect(Object.keys(post.responses)).toEqual(expect.arrayContaining(["200", "400", "404", "409"]));
    expect(committed.components.schemas.ResolveRefundDto.properties.outcome.enum).toEqual(["CONFIRMED", "FAILED"]);
    expect(committed.components.schemas.ResolveRefundResultDto.properties.status.enum).toEqual(["CONFIRMED", "FAILED"]);
  });

  it("O-07 reconciliation: the response schema carries phases, complete, scan paging, refundRecovery and unconfirmedRefunds; the cursor and the 409 are documented", () => {
    const rec = committed.components.schemas.ReconcileResponseDto.properties;
    for (const k of [
      "phases",
      "complete",
      "scan",
      "refundRecovery",
      "unconfirmedRefunds",
      "invalidRecords",
      "providerRejected",
      "deferredChecks",
      "mismatches",
    ])
      expect(rec).toHaveProperty(k);
    expect(Object.keys(committed.components.schemas.ReconcileScanDto.properties).sort()).toEqual([
      "hasMore",
      "nextCursor",
      "pages",
      "resumed",
      "scanned",
      "stoppedReason",
    ]);
    expect(Object.keys(committed.components.schemas.RefundRecoveryDto.properties).sort()).toEqual([
      "failed",
      "hasMore",
      "markedUnknown",
      "released",
    ]);
    for (const p of ["/api/v1/payments/reconcile", "/api/v1/internal/reconcile-paymob"]) {
      const post = op("post", p);
      expect(post.parameters.map((x: { name: string }) => x.name)).toEqual(
        expect.arrayContaining(["days", "audit", "cursor"]),
      );
      expect(post.responses["409"].description).toContain("RECONCILE_ALREADY_RUNNING");
    }
    expect(op("post", "/api/v1/payments/reconcile").responses["502"].description).toContain("refund recovery");
  });

  it("O-08 the notification outbox admin and internal routes are documented with their error codes", () => {
    const paths = Object.keys(committed.paths);
    for (const p of [
      "/api/v1/admin/notification-outbox",
      "/api/v1/admin/notification-outbox/summary",
      "/api/v1/admin/notification-outbox/{id}/requeue",
      "/api/v1/admin/notification-outbox/{id}/mark-delivered",
      "/api/v1/internal/notifications/dispatch",
    ]) {
      expect(paths).toContain(p);
    }
    expect(op("post", "/api/v1/admin/notification-outbox/{id}/requeue").responses["400"].description).toContain(
      "OUTBOX_DUPLICATE_RISK",
    );
    expect(op("post", "/api/v1/admin/notification-outbox/{id}/requeue").responses["409"].description).toContain(
      "OUTBOX_NOT_REQUEUEABLE",
    );
    expect(
      op("get", "/api/v1/admin/notification-outbox").parameters.find((p: { name: string }) => p.name === "status")
        .schema.enum,
    ).toEqual(["PENDING", "SENDING", "SENT", "FAILED", "UNKNOWN"]);
  });
});
