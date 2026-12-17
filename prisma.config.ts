import "dotenv/config";
import { defineConfig } from "prisma/config";

/**
 * Prisma 7 keeps the connection settings for the CLI (migrate, db push, db execute, studio) here and no longer in schema.prisma.
 * The running app does not read this file: it connects through the driver adapter in src/prisma/client-factory.ts.
 * The CLI uses the DIRECT url (no pooler) when there is one, the same as `directUrl` did before.
 */
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "node scripts/seed.js",
  },
  datasource: {
    url: process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || "",
    ...(process.env.SHADOW_DATABASE_URL ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL } : {}),
  },
});
