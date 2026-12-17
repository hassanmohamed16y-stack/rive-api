import { Prisma } from "../generated/prisma/client";

/**
 * Soft-delete rules for Product, Order and User (they were a `$use` middleware before Prisma 6;
 * `$use` no longer exists, so they are a client extension now). Behaviour is the same:
 *  - delete / deleteMany set `deletedAt` instead of removing the row (inside a transaction too);
 *  - reads (find*, count, aggregate, groupBy) hide rows with `deletedAt` unless the call passes
 *    `includeDeleted: true`;
 *  - update / updateMany / create / upsert are not changed.
 * findUnique stays findUnique: Prisma accepts extra non-unique filters next to the unique key.
 */
export const SOFT_DELETE_MODELS: ReadonlySet<string> = new Set(["Product", "Order", "User"]);

const FILTERED_READS: ReadonlySet<string> = new Set([
  "findUnique",
  "findUniqueOrThrow",
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
]);

type AnyArgs = Record<string, unknown> | undefined;

export function softDeleteMethods() {
  return {
    async delete(this: unknown, args: AnyArgs) {
      const ctx = Prisma.getExtensionContext(this) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
      const rest = { ...(args ?? {}) };
      delete rest.includeDeleted;
      return ctx.update({ ...rest, data: { deletedAt: new Date() } });
    },
    async deleteMany(this: unknown, args: AnyArgs) {
      const ctx = Prisma.getExtensionContext(this) as unknown as Record<string, (a: unknown) => Promise<unknown>>;
      const rest = { ...(args ?? {}) };
      delete rest.includeDeleted;
      return ctx.updateMany({ ...rest, where: rest.where ?? {}, data: { deletedAt: new Date() } });
    },
  };
}

export async function softDeleteReadHook({
  model,
  operation,
  args,
  query,
}: {
  model: string;
  operation: string;
  args: unknown;
  query: (args: never) => Promise<unknown>;
}) {
  if (!SOFT_DELETE_MODELS.has(model) || !FILTERED_READS.has(operation)) {
    return query(args as never);
  }
  const next: Record<string, unknown> = { ...((args as AnyArgs) ?? {}) };
  const includeDeleted = next.includeDeleted === true;
  delete next.includeDeleted;
  if (!includeDeleted) {
    next.where = { ...((next.where as object) ?? {}), deletedAt: null };
  }
  return query(next as never);
}

export const softDeleteExtension = Prisma.defineExtension({
  name: "soft-delete",
  model: {
    product: softDeleteMethods(),
    order: softDeleteMethods(),
    user: softDeleteMethods(),
  },
  query: { $allModels: { $allOperations: softDeleteReadHook as never } },
});
