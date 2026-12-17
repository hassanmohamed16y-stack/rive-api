import { ForbiddenException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { AuthService } from "./auth.service";

jest.mock("bcrypt", () => ({ hash: jest.fn(async () => "hashed"), hashSync: jest.fn(() => "d"), compare: jest.fn() }));

/** P2b-S2-6: the legacy POST admin/users must reload the creator and may not hand out admin accounts to limited staff. */
describe("legacy create-admin privilege (P2b-S2-6)", () => {
  const build = (creatorRole: string | null, active = true) => {
    const prisma: any = {
      user: {
        findUnique: jest.fn(async (args: any) => {
          if (args.where.email) return null; // the new account does not exist yet
          return {
            isActive: active,
            isBlocked: false,
            roleRecord: creatorRole
              ? { name: creatorRole, permissions: [{ permission: { key: "users.create" } }] }
              : null,
          };
        }),
        create: jest.fn(async ({ data }: any) => ({ id: "new-1", ...data })),
      },
    };
    const audit: any = { record: jest.fn() };
    const svc = new AuthService(prisma, new JwtService({ secret: "x".repeat(40) }), audit, {
      sendEmail: jest.fn(),
    } as any);
    return { svc, prisma };
  };
  const dto: any = { fullName: "New Admin", email: "new@rive.com", password: "Passw0rdOK", role: "ADMIN" };

  it("a limited staff member holding only users.create cannot create an ADMIN account", async () => {
    const { svc, prisma } = build("users_manager");
    await expect(svc.createAdminUser(dto, "staff-1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.user.create).not.toHaveBeenCalled();
  });

  it("a creator without any role record, or an inactive creator, is refused too", async () => {
    await expect(build(null).svc.createAdminUser(dto, "staff-1")).rejects.toBeInstanceOf(ForbiddenException);
    await expect(build("full_admin", false).svc.createAdminUser(dto, "owner")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("a Full Admin can still use the legacy endpoint", async () => {
    const { svc, prisma } = build("full_admin");
    await expect(svc.createAdminUser(dto, "owner")).resolves.toMatchObject({ email: "new@rive.com" });
    expect(prisma.user.create).toHaveBeenCalledTimes(1);
  });
});
