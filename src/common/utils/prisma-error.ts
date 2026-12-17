/**
 * Type guard for checking a Prisma error's code without importing Prisma's
 * runtime error classes, since errors caught from `$transaction`/query calls
 * are not always guaranteed to be `instanceof PrismaClientKnownRequestError`.
 */
export function isPrismaErrorCode(error: unknown, code: string): boolean {
  return (error as { code?: string } | null)?.code === code;
}

/**
 * Which column(s) / index a unique-violation (P2002) is about, as lowercase strings.
 * Prisma 5/6 put the columns in `meta.target`. With the Prisma 7 driver adapter `meta.target` is gone and the answer is in
 * `meta.driverAdapterError.cause.constraint` (`{ fields: [...] }` or `{ index: "Table_col_key" }`). Both shapes are read.
 */
export function uniqueViolationTargets(error: unknown): string[] {
  const meta = (error as { meta?: Record<string, any> } | null)?.meta;
  const out: string[] = [];
  const target = meta?.target;
  if (Array.isArray(target)) out.push(...target.map(String));
  else if (target !== undefined && target !== null) out.push(String(target));
  const constraint = meta?.driverAdapterError?.cause?.constraint;
  if (Array.isArray(constraint?.fields)) out.push(...constraint.fields.map(String));
  if (typeof constraint?.index === "string") out.push(constraint.index);
  return out.map((s) => s.toLowerCase());
}
