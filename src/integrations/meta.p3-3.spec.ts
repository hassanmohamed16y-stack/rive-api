/** P2b-S2-15: Meta verify GET is throttled; a retried delivery (same message id) creates no duplicate. */
import "reflect-metadata";
import { Prisma } from "../generated/prisma/client";
import { MetaController } from "./meta.controller";
import { MetaService } from "./meta.service";

describe("P2b-S2-15 Meta webhook", () => {
  it("GET verify is throttled (verify-token guessing), not skipped", () => {
    const fn = MetaController.prototype.verifyWebhook;
    expect(Reflect.getMetadata("THROTTLER:SKIPdefault", fn)).not.toBe(true);
    expect(Reflect.getMetadata("THROTTLER:LIMITdefault", fn)).toBeLessThanOrEqual(30);
    expect(Reflect.getMetadata("THROTTLER:TTLdefault", fn)).toBe(60000);
  });

  const payload = (mid?: string) => ({
    object: "page",
    entry: [{ messaging: [{ sender: { id: "cust-1" }, message: { text: "hi", ...(mid ? { mid } : {}) } }] }],
  });
  const setup = () => {
    const prisma: any = {
      metaConversation: {
        findUnique: jest.fn().mockResolvedValue({ id: "conv-1" }),
        create: jest.fn(),
        update: jest.fn(),
      },
      metaMessage: { create: jest.fn() },
    };
    return { prisma, service: new MetaService(prisma, { record: jest.fn() } as any) };
  };

  it("stores the Meta message id", async () => {
    const { prisma, service } = setup();
    await service.handleWebhookPayload(payload("m_1"));
    expect(prisma.metaMessage.create.mock.calls[0][0].data.externalId).toBe("m_1");
  });

  it("a redelivery of the same message id is ignored: no error, no conversation bump", async () => {
    const { prisma, service } = setup();
    prisma.metaMessage.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("dup", { code: "P2002", clientVersion: "x" }),
    );
    await expect(service.handleWebhookPayload(payload("m_1"))).resolves.toEqual({ success: true });
    expect(prisma.metaConversation.update).not.toHaveBeenCalled();
  });
});
