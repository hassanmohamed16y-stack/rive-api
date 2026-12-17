import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";

/**
 * The ONE place that builds a Prisma client (app, seed, scripts and tests all call it).
 * Prisma 7 talks to PostgreSQL through the `pg` driver adapter, so the pool is set here, in the open:
 *  - DATABASE_POOL_MAX                connections per process (default: `connection_limit` from the URL, else 10)
 *  - DATABASE_CONNECT_TIMEOUT_MS      give up opening a connection after this long (default 5000)
 *  - DATABASE_IDLE_TIMEOUT_MS         close a connection that sat unused this long (default 30000)
 * The `pg` driver verifies TLS certificates (the old engine could be told to ignore a bad one): see docs/DAY_ONE_SERVER_CHECKLIST.md if the
 * database is reached over TLS with a self-signed certificate.
 */
function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/** Prisma-style URL parameters the `pg` driver does not know: `connection_limit` (pool size) and `schema`. Read them here so existing URLs keep working. */
export function urlHints(connectionString: string | undefined): { connectionLimit?: number; schema?: string } {
  if (!connectionString) return {};
  try {
    const q = new URL(connectionString).searchParams;
    const limit = Number(q.get("connection_limit"));
    return {
      connectionLimit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
      schema: q.get("schema") || undefined,
    };
  } catch {
    return {};
  }
}

const currentEnv = (): Record<string, string | undefined> => ({
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_POOL_MAX: process.env.DATABASE_POOL_MAX,
  DATABASE_CONNECT_TIMEOUT_MS: process.env.DATABASE_CONNECT_TIMEOUT_MS,
  DATABASE_IDLE_TIMEOUT_MS: process.env.DATABASE_IDLE_TIMEOUT_MS,
});

export function prismaPoolOptions(
  env: Record<string, string | undefined> = currentEnv(),
  connectionString: string | undefined = env.DATABASE_URL,
) {
  return {
    max: positiveInt(env.DATABASE_POOL_MAX, urlHints(connectionString).connectionLimit ?? 10),
    connectionTimeoutMillis: positiveInt(env.DATABASE_CONNECT_TIMEOUT_MS, 5000),
    idleTimeoutMillis: positiveInt(env.DATABASE_IDLE_TIMEOUT_MS, 30000),
  };
}

export function createPrismaAdapter(connectionString: string | undefined = process.env.DATABASE_URL) {
  const { schema } = urlHints(connectionString);
  return new PrismaPg(
    { connectionString, ...prismaPoolOptions(currentEnv(), connectionString) },
    schema ? { schema } : undefined,
  );
}

export function createPrismaClient(connectionString?: string): PrismaClient {
  return new PrismaClient({ adapter: createPrismaAdapter(connectionString) });
}
