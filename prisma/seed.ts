import { seedDatabase } from "./seed-logic";
import { createPrismaClient } from "../src/prisma/client-factory";

const prisma = createPrismaClient();

seedDatabase(prisma)
  .catch((error) => {
    console.error("Seed failed:", error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
