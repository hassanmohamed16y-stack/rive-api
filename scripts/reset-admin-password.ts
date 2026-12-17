import { UserRole } from "../src/generated/prisma/client";
import * as bcrypt from "bcrypt";
import { parseResetAdminArgs } from "./reset-admin-args";
import { createPrismaClient } from "../src/prisma/client-factory";

const prisma = createPrismaClient();

async function resetAdminPassword() {
  const { email: targetEmail, password: newPassword } = parseResetAdminArgs(process.argv.slice(2), process.env);

  console.log(`[Reset Admin] Target email: ${targetEmail}`);

  const hashedPassword = await bcrypt.hash(newPassword, 12);

  const fullAdminRole = await prisma.role.findUnique({
    where: { name: "full_admin" },
  });

  const existingUser = await prisma.user.findUnique({
    where: { email: targetEmail },
  });

  if (existingUser) {
    await prisma.user.update({
      where: { id: existingUser.id },
      data: {
        passwordHash: hashedPassword,
        isActive: true,
        failedLoginAttempts: 0,
        lockedUntil: null,
        role: UserRole.ADMIN,
        ...(fullAdminRole ? { roleId: fullAdminRole.id } : {}),
      },
    });
    console.log(`[Reset Admin] Successfully reset password and unlocked account for ${targetEmail}.`);
  } else {
    await prisma.user.create({
      data: {
        fullName: "RIVÉ Admin",
        email: targetEmail,
        passwordHash: hashedPassword,
        role: UserRole.ADMIN,
        isActive: true,
        ...(fullAdminRole ? { roleId: fullAdminRole.id } : {}),
      },
    });
    console.log(`[Reset Admin] Admin account ${targetEmail} did not exist and has been created.`);
  }

  // The password is never printed (logs/CI output keep it forever).
  console.log("[Reset Admin] The new password is set.");
}

resetAdminPassword()
  .catch((error) => {
    console.error("[Reset Admin] Failed to reset admin password:", error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
