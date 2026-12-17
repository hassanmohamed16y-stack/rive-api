import { addInactiveGovernorates } from "./governorates";
import { createPrismaClient } from "../src/prisma/client-factory";

const prisma = createPrismaClient();

addInactiveGovernorates(prisma)
  .then((created) => console.log(`[Governorates] added ${created} inactive zone(s).`))
  .catch((error) => {
    console.error("Adding governorates failed:", error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
