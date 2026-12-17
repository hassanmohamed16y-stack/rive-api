import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "../generated/prisma/client";
import { createPrismaAdapter } from "./client-factory";
import { softDeleteExtension } from "./soft-delete.extension";

/**
 * The injected client is the base client wrapped with the soft-delete extension
 * (see soft-delete.extension.ts). The constructor returns the extended client, so every
 * `this.prisma.product...` call goes through the rules; the Nest lifecycle hooks are put on it.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ adapter: createPrismaAdapter() });
    const extended = this.$extends(softDeleteExtension) as unknown as PrismaService;
    Object.defineProperty(extended, "onModuleInit", { value: () => extended.$connect(), enumerable: false });
    Object.defineProperty(extended, "onModuleDestroy", { value: () => extended.$disconnect(), enumerable: false });
    return extended;
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
