import { PrismaClient, UserRole } from "../src/generated/prisma/client";
import * as bcrypt from "bcrypt";
import { PERMISSION_CATALOG } from "../src/auth/permission-catalog";
import { DEFAULT_MESSAGE_TEMPLATES } from "./message-templates";
import { DEFAULT_ROLES } from "./staff-policy";

/**
 * True when the database has never been seeded (no roles yet), or when
 * SEED_FORCE=true is set. Starting data is only written on a first run,
 * so things the store owner deleted or edited (roles, templates, pages...)
 * are not brought back by later runs.
 */
export async function isFirstSeedRun(prisma: PrismaClient): Promise<boolean> {
  if (process.env.SEED_FORCE === "true") return true;
  return (await prisma.role.count()) === 0;
}

/**
 * Seeds only what a real store needs to start: permissions, staff roles, the
 * first admin account, site settings (store closed for maintenance), message
 * templates and the static pages (unpublished, empty, filled from the admin).
 * No products, categories, shipping zones, customers or sample activity:
 * those are added for real from the admin dashboard.
 */
/**
 * A8: the first admin's email comes from SEED_ADMIN_EMAIL. There is no default: a public, guessable address for the most powerful
 * account is exactly what an attacker tries first.
 */
export function readSeedAdminEmail(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.SEED_ADMIN_EMAIL ?? "").trim().toLowerCase();
  if (!raw) {
    throw new Error(
      "SEED_ADMIN_EMAIL is not set: refusing to create the first admin without an email chosen by the owner",
    );
  }
  if (raw.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
    throw new Error("SEED_ADMIN_EMAIL must be a valid email address");
  }
  return raw;
}

export async function seedDatabase(prisma: PrismaClient): Promise<void> {
  const firstRun = await isFirstSeedRun(prisma);

  // Validate everything the first admin needs BEFORE writing anything. Roles are what "this database was seeded" is judged by
  // (isFirstSeedRun), so a run that wrote roles and then stopped on a missing email/password would leave a database that every
  // later run treats as finished, and the admin would never be created.
  let adminEmail = "";
  let adminPasswordToUse = "";
  if (firstRun) {
    adminEmail = readSeedAdminEmail();
    const alreadyThere = await prisma.user.findUnique({ where: { email: adminEmail } });
    if (!alreadyThere) {
      // P2b-S3-007: no public default password. The first admin is created only with a password the owner chose.
      const adminPassword = process.env.ADMIN_INITIAL_PASSWORD;
      if (!adminPassword) {
        throw new Error(
          "ADMIN_INITIAL_PASSWORD is not set: refusing to create the first admin with a default password",
        );
      }
      if (adminPassword.length < 12) {
        throw new Error("ADMIN_INITIAL_PASSWORD must be at least 12 characters");
      }
      adminPasswordToUse = adminPassword;
    }
  }

  // Seed permissions
  const permissionsData = PERMISSION_CATALOG.map(({ key, label }) => ({ key, label }));

  const permissionMap = new Map<string, string>();
  for (const perm of permissionsData) {
    const createdPerm = await prisma.permission.upsert({
      where: { key: perm.key },
      update: { label: perm.label },
      create: perm,
    });
    permissionMap.set(perm.key, createdPerm.id);
  }

  // Seed roles
  const rolesData = DEFAULT_ROLES.map((r) => ({
    ...r,
    permissionKeys: r.permissionKeys ?? permissionsData.map((p) => p.key),
  }));

  const roleMap = new Map<string, string>();
  // After the first run only full_admin is kept in sync (it must hold the whole
  // catalog); other roles belong to the store owner and are left untouched.
  for (const roleDef of rolesData.filter((r) => firstRun || r.name === "full_admin")) {
    const role = await prisma.role.upsert({
      where: { name: roleDef.name },
      update: { label: roleDef.label },
      create: {
        name: roleDef.name,
        label: roleDef.label,
      },
    });
    roleMap.set(roleDef.name, role.id);

    // Sync role permissions
    const permIds = roleDef.permissionKeys.map((k) => permissionMap.get(k)).filter((id): id is string => Boolean(id));

    await prisma.rolePermission.deleteMany({
      where: { roleId: role.id },
    });

    if (permIds.length > 0) {
      await prisma.rolePermission.createMany({
        data: permIds.map((permissionId) => ({
          roleId: role.id,
          permissionId,
        })),
        skipDuplicates: true,
      });
    }
  }

  const fullAdminRoleId = roleMap.get("full_admin");

  if (!firstRun) {
    // Only repair an existing default admin that lost its role; never create
    // accounts (with known passwords) or re-insert demo data on an existing DB.
    // On an existing database the repair only runs when the owner still provides the email; a missing value never blocks a deploy.
    const repairEmail = (process.env.SEED_ADMIN_EMAIL ?? "").trim().toLowerCase();
    const existing = repairEmail ? await prisma.user.findUnique({ where: { email: repairEmail } }) : null;
    if (existing && !existing.roleId && fullAdminRoleId) {
      await prisma.user.update({
        where: { id: existing.id },
        data: { roleId: fullAdminRoleId, role: UserRole.ADMIN },
      });
    }
    console.log(
      "[Seed] Existing database detected: permissions synced, default data skipped (set SEED_FORCE=true to reseed).",
    );
    return;
  }

  // The admin user is only created or migrated here, never resetting passwordHash
  const existingAdmin = await prisma.user.findUnique({
    where: { email: adminEmail },
  });

  if (!existingAdmin) {
    const hashedPassword = await bcrypt.hash(adminPasswordToUse, 10);

    await prisma.user.create({
      data: {
        fullName: "RIVÉ Admin",
        email: adminEmail,
        passwordHash: hashedPassword,
        role: UserRole.ADMIN,
        roleId: fullAdminRoleId,
        isActive: true,
      },
    });
    console.log("[Seed] Created the initial admin user (SEED_ADMIN_EMAIL).");
  } else if (!existingAdmin.roleId && fullAdminRoleId) {
    await prisma.user.update({
      where: { id: existingAdmin.id },
      data: {
        roleId: fullAdminRoleId,
        role: UserRole.ADMIN,
        isActive: true,
      },
    });
    console.log("[Seed] Updated role/roleId for the existing admin user.");
  } else {
    console.log("[Seed] The admin user already exists. Password hash was preserved (untouched).");
  }

  // The store starts closed: it opens from the admin settings when it is ready.
  await prisma.siteSettings.upsert({
    where: { id: "default" },
    update: {},
    create: { id: "default", storeName: "RIVÉ", isMaintenanceMode: true },
  });

  // Seed Message Templates (wording lives in prisma/message-templates.ts). Created only when missing: the owner's edits are never overwritten.
  for (const tpl of DEFAULT_MESSAGE_TEMPLATES) {
    await prisma.messageTemplate.upsert({
      where: { key: tpl.key },
      update: {}, // never overwrite an edited template
      create: tpl,
    });
  }

  // Static pages the store links to. They start empty and unpublished; the
  // owner writes and publishes them from the admin (pages are edited, not created, there).
  const staticPagesData = [
    { slug: "about-us", titleAr: "من نحن", titleEn: "About Us" },
    { slug: "return-policy", titleAr: "سياسة الاسترجاع", titleEn: "Return Policy" },
    { slug: "faq", titleAr: "الأسئلة الشائعة", titleEn: "FAQ" },
    { slug: "terms", titleAr: "الشروط والأحكام", titleEn: "Terms & Conditions" },
  ];

  for (const page of staticPagesData) {
    await prisma.staticPage.upsert({
      where: { slug: page.slug },
      update: {},
      create: { ...page, contentAr: "", contentEn: "", isPublished: false },
    });
  }
}
