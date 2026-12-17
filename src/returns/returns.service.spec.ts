import { BadRequestException, NotFoundException } from "@nestjs/common";
import { RETURN_TRANSITIONS, ReturnsService, authorizesRefund } from "./returns.service";

const row = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  orderId: "o1",
  type: "RETURN",
  status: "REQUESTED",
  receivedAt: null,
  inspectedAt: null,
  inspectionResult: null,
  decidedAt: null,
  ...over,
});

function make(orderStatus = "DELIVERED", current: Record<string, unknown> = row()) {
  const state = { current: { ...current } as Record<string, any> };
  const prisma: any = {
    order: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: "o1", orderNumber: "RIV-1", customerName: "Mona", status: orderStatus }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ id: "o1", status: orderStatus }]),
    returnRequest: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: "r1", orderId: "o1", status: "REQUESTED" }),
      findUnique: jest.fn(async () => ({ ...state.current })),
      findUniqueOrThrow: jest.fn(async () => ({ ...state.current })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.status !== undefined && where.status !== state.current.status) return { count: 0 };
        Object.assign(state.current, data);
        return { count: 1 };
      }),
    },
    refund: { findFirst: jest.fn().mockResolvedValue(null) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    orderItem: {
      findMany: jest
        .fn()
        .mockResolvedValue([
          { id: "i1", quantity: 2, restockedQuantity: 0, productVariantId: "v1", productVariant: { sku: "SKU-1" } },
        ]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    productVariant: { update: jest.fn().mockResolvedValue({}) },
  };
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma));
  const audit: any = { record: jest.fn() };
  const push: any = {
    draft: jest.fn((kind: string, title: string, body: string, url: string) => ({ kind, title, body, url })),
    notify: jest.fn().mockResolvedValue(true),
    kick: jest.fn(),
  };
  return { prisma, audit, push, state, service: new ReturnsService(prisma, audit, push) };
}

const NOTE = "Checked: tags on, unworn";

describe("ReturnsService", () => {
  it("opens a return for a delivered order under the order lock, journals it in the same transaction and tells the team", async () => {
    const { service, prisma, push } = make();
    await service.create(
      { order: "RIV-1", type: "EXCHANGE", reason: "المقاس صغير" },
      { userId: "a1", source: "admin" },
    );
    expect(prisma.$queryRaw).toHaveBeenCalled(); // SELECT ... FOR UPDATE on the order
    expect(prisma.returnRequest.create.mock.calls[0][0].data).toMatchObject({
      orderId: "o1",
      type: "EXCHANGE",
      source: "admin",
      createdById: "a1",
    });
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: "return.requested", entityId: "o1" }),
    });
    expect(push.draft).toHaveBeenCalledWith(
      "return.requested",
      expect.stringContaining("استبدال"),
      expect.stringContaining("RIV-1"),
      "/dashboard/returns",
    );
  });

  it("refuses orders that were not shipped and duplicate open requests (with codes)", async () => {
    const pending = make("PENDING");
    await expect(
      pending.service.create({ order: "o1", type: "RETURN", reason: "x y" }, { source: "agent" }),
    ).rejects.toMatchObject({ response: { code: "RETURN_ORDER_NOT_RETURNABLE" } });

    const dup = make();
    dup.prisma.returnRequest.findFirst.mockResolvedValue({ id: "r0" });
    await expect(
      dup.service.create({ order: "o1", type: "RETURN", reason: "x y" }, { source: "agent" }),
    ).rejects.toMatchObject({ response: { code: "RETURN_ALREADY_OPEN" } });
    // an INSPECTED or APPROVED return also counts as open
    expect(dup.prisma.returnRequest.findFirst.mock.calls[0][0].where.status.in).toEqual([
      "REQUESTED",
      "RECEIVED",
      "INSPECTED",
      "APPROVED",
    ]);
  });

  it("Phase 4C order: receive -> inspect -> approve, each with who/when and an audit entry", async () => {
    const { service, state, prisma } = make();
    await service.transition("r1", "receive", { note: "parcel ok" }, "a1");
    expect(state.current).toMatchObject({ status: "RECEIVED", receivedById: "a1", receivedNote: "parcel ok" });
    expect(state.current.receivedAt).toBeInstanceOf(Date);
    await service.transition("r1", "inspect", { result: "PASSED", note: NOTE }, "a2");
    expect(state.current).toMatchObject({
      status: "INSPECTED",
      inspectedById: "a2",
      inspectionResult: "PASSED",
      inspectionNote: NOTE,
    });
    await service.transition("r1", "approve", { note: "Approved for refund" }, "a3");
    expect(state.current).toMatchObject({ status: "APPROVED", decidedById: "a3", decisionNote: "Approved for refund" });
    expect(authorizesRefund(state.current as any)).toBe(true);
    const audits = prisma.auditLog.create.mock.calls.map((c: any[]) => c[0].data);
    expect(audits.map((a: any) => [a.action, a.changes.from, a.changes.to])).toEqual([
      ["return.status", "REQUESTED", "RECEIVED"],
      ["return.status", "RECEIVED", "INSPECTED"], // RIV-REV-024: inspection alone does not change the shelf count
      ["return.stock_restored", undefined, undefined], // the return was approved: goods put back once, journaled
      ["return.status", "INSPECTED", "APPROVED"],
    ]);
    expect(audits[1].changes).toMatchObject({ inspectionResult: "PASSED", note: NOTE });
  });

  describe("A6 / RIV-REV-024: stock goes back when a return that PASSED inspection is APPROVED, once", () => {
    const inspected = (extra: Record<string, unknown> = {}) =>
      make(
        "DELIVERED",
        row({
          status: "INSPECTED",
          receivedAt: new Date(),
          inspectedAt: new Date(),
          inspectionResult: "PASSED",
          stockRestoredAt: null,
          ...extra,
        }),
      );
    const received = () =>
      make("DELIVERED", row({ status: "RECEIVED", receivedAt: new Date(), stockRestoredAt: null }));

    it("APPROVED: every unsold-back unit returns to the variant, the line is marked and the return is stamped", async () => {
      const { service, prisma, state } = inspected();
      await service.transition("r1", "approve", { note: "Approved" }, "a3");
      expect(prisma.orderItem.updateMany).toHaveBeenCalledWith({
        where: { id: "i1", restockedQuantity: { lte: 0 } },
        data: { restockedQuantity: { increment: 2 } },
      });
      expect(prisma.productVariant.update).toHaveBeenCalledWith({
        where: { id: "v1" },
        data: { stock: { increment: 2 } },
      });
      expect(state.current.stockRestoredAt).toBeInstanceOf(Date);
    });

    it("the inspection itself (PASSED or FAILED) never touches stock", async () => {
      for (const result of ["PASSED", "FAILED"] as const) {
        const { service, prisma } = received();
        await service.transition("r1", "inspect", { result, note: NOTE }, "a2");
        expect(prisma.productVariant.update).not.toHaveBeenCalled();
        expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
      }
    });

    it("RIV-REV-024: a return rejected after a PASSED inspection leaves the shelf count untouched", async () => {
      const { service, prisma, state } = inspected();
      await service.transition("r1", "reject", { note: "Rejected: customer wore it" }, "a3");
      expect(state.current.status).toBe("REJECTED");
      expect(prisma.productVariant.update).not.toHaveBeenCalled();
      expect(prisma.orderItem.updateMany).not.toHaveBeenCalled();
    });

    it("close never touches stock", async () => {
      const { service, prisma } = make(
        "DELIVERED",
        row({
          status: "APPROVED",
          receivedAt: new Date(),
          inspectedAt: new Date(),
          inspectionResult: "PASSED",
          decidedAt: new Date(),
          stockRestoredAt: new Date(),
        }),
      );
      await service.transition("r1", "close", {}, "a3");
      expect(prisma.productVariant.update).not.toHaveBeenCalled();
    });

    it("a return that already restored stock restores nothing again", async () => {
      const { service, prisma } = inspected({ stockRestoredAt: new Date() });
      await service.transition("r1", "approve", { note: "Approved" }, "a3");
      expect(prisma.productVariant.update).not.toHaveBeenCalled();
    });

    it("only the listed items return, never more than were sold or are left; unknown SKUs are skipped and journaled", async () => {
      const { service, prisma } = inspected({
        items: [
          { sku: "SKU-1", qty: 5 },
          { sku: "GHOST", qty: 1 },
        ],
      });
      await service.transition("r1", "approve", { note: "Approved" }, "a3");
      expect(prisma.productVariant.update).toHaveBeenCalledWith({
        where: { id: "v1" },
        data: { stock: { increment: 2 } },
      }); // clamped to what was sold
      const audit = prisma.auditLog.create.mock.calls
        .map((c: any[]) => c[0].data)
        .find((a: any) => a.action === "return.stock_restored");
      expect(audit.changes.skipped).toEqual(
        expect.arrayContaining([
          { sku: "SKU-1", reason: "more_than_sold_or_already_restored" },
          { sku: "GHOST", reason: "not_in_order" },
        ]),
      );
    });

    it("a line whose counter changed meanwhile (lost the conditional update) is skipped, not added", async () => {
      const { service, prisma } = inspected();
      prisma.orderItem.updateMany.mockResolvedValueOnce({ count: 0 });
      await service.transition("r1", "approve", { note: "Approved" }, "a3");
      expect(prisma.productVariant.update).not.toHaveBeenCalled();
    });
  });

  it("only allows valid status moves: no approval before receipt or before inspection", async () => {
    expect(RETURN_TRANSITIONS.REQUESTED).toEqual(["RECEIVED", "REJECTED"]);
    const requested = make();
    await expect(requested.service.transition("r1", "approve", { note: NOTE }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_INVALID_TRANSITION" },
    });
    await expect(
      requested.service.transition("r1", "inspect", { result: "PASSED", note: NOTE }, "a1"),
    ).rejects.toMatchObject({ response: { code: "RETURN_INVALID_TRANSITION" } });
    const received = make("DELIVERED", row({ status: "RECEIVED", receivedAt: new Date() }));
    await expect(received.service.transition("r1", "approve", { note: NOTE }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_INVALID_TRANSITION" },
    });
    expect(requested.state.current.status).toBe("REQUESTED");
    expect(received.state.current.status).toBe("RECEIVED");
  });

  it("a failed inspection cannot be approved, only rejected", async () => {
    const { service, state } = make(
      "DELIVERED",
      row({ status: "INSPECTED", receivedAt: new Date(), inspectedAt: new Date(), inspectionResult: "FAILED" }),
    );
    await expect(service.transition("r1", "approve", { note: NOTE }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_INSPECTION_NOT_PASSED" },
    });
    await service.transition("r1", "reject", { note: "Worn, not accepted" }, "a1");
    expect(state.current.status).toBe("REJECTED");
  });

  it("inspection, approval and rejection need a note; inspection needs a result", async () => {
    const { service } = make("DELIVERED", row({ status: "RECEIVED", receivedAt: new Date() }));
    await expect(service.transition("r1", "inspect", { result: "PASSED" }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_NOTE_REQUIRED" },
    });
    await expect(service.transition("r1", "inspect", { note: NOTE }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_INSPECTION_RESULT_REQUIRED" },
    });
    await expect(service.transition("r1", "reject", { note: "no" }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_NOTE_REQUIRED" },
    });
  });

  it("an approval backing a refund in progress cannot be closed", async () => {
    const approved = row({
      status: "APPROVED",
      receivedAt: new Date(),
      inspectedAt: new Date(),
      inspectionResult: "PASSED",
      decidedAt: new Date(),
    });
    const { service, prisma, state } = make("DELIVERED", approved);
    prisma.refund.findFirst.mockResolvedValue({ id: "rf1" });
    await expect(service.transition("r1", "close", {}, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_REFUND_IN_PROGRESS" },
    });
    expect(state.current.status).toBe("APPROVED");
  });

  it("an approval made by the old flow (before receipt) can still be marked received; a new one cannot", async () => {
    const legacy = make("DELIVERED", row({ status: "APPROVED", decidedAt: new Date() }));
    expect(authorizesRefund(legacy.state.current as any)).toBe(false);
    await legacy.service.transition("r1", "receive", {}, "a1");
    expect(legacy.state.current.status).toBe("RECEIVED");
    const fresh = make(
      "DELIVERED",
      row({
        status: "APPROVED",
        receivedAt: new Date(),
        inspectedAt: new Date(),
        inspectionResult: "PASSED",
        decidedAt: new Date(),
      }),
    );
    await expect(fresh.service.transition("r1", "receive", {}, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_INVALID_TRANSITION" },
    });
  });

  it("the PATCH route only receives or closes; decisions need their own route", async () => {
    const { service } = make();
    await expect(service.updateStatus("r1", "APPROVED", "ok", "a1")).rejects.toMatchObject({
      response: { code: "RETURN_USE_DECISION_ENDPOINT" },
    });
    await expect(service.updateStatus("r1", "REJECTED", "ok", "a1")).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.updateStatus("r1", "RECEIVED", undefined, "a1")).resolves.toMatchObject({
      status: "RECEIVED",
    });
  });

  it("reports a concurrent change and an unknown return", async () => {
    const { service, prisma } = make();
    prisma.returnRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.transition("r1", "reject", { note: "Changed mind" }, "a1")).rejects.toMatchObject({
      response: { code: "RETURN_CHANGED" },
    });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    prisma.returnRequest.findUnique.mockResolvedValue(null);
    await expect(service.transition("nope", "receive", {}, "a1")).rejects.toBeInstanceOf(NotFoundException);
  });
});
