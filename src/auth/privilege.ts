import { ForbiddenException } from "@nestjs/common";
import { Prisma } from "../generated/prisma/client";
import { PrismaService } from "../prisma/prisma.service";

/**
 * RIV-REV-069: privilege rules for anything that creates, changes or assigns staff roles.
 *
 * The actor is ALWAYS reloaded from the database by id: the controller's `req.user` (or an object a caller builds) is never
 * trusted for authority, so calling a service directly cannot escalate either. `full_admin` may do everything; any other
 * staff member may only hand out roles whose permissions they hold themselves, never `full_admin`, and may not modify an
 * account that holds more authority than they do.
 */
export const FULL_ADMIN_ROLE = "full_admin";

export interface Actor {
  id: string;
  isFullAdmin: boolean;
  permissions: ReadonlySet<string>;
}

type Db = Prisma.TransactionClient | PrismaService;

export async function loadActor(db: Db, actorId: string): Promise<Actor> {
  const user = await db.user.findUnique({
    where: { id: actorId },
    select: {
      isActive: true,
      isBlocked: true,
      roleRecord: { select: { name: true, permissions: { select: { permission: { select: { key: true } } } } } },
    },
  });
  if (!user || !user.isActive || user.isBlocked)
    throw new ForbiddenException("The acting account is not allowed to manage users");
  const permissions = new Set((user.roleRecord?.permissions ?? []).map((p) => p.permission.key));
  return { id: actorId, isFullAdmin: user.roleRecord?.name === FULL_ADMIN_ROLE, permissions };
}

export interface RoleLike {
  name: string;
  permissions?: Array<{ permission: { key: string } }>;
}

/** Throws unless `actor` may give someone this role (or these permission keys). */
export function assertMayGrantRole(actor: Actor, role: RoleLike): void {
  if (actor.isFullAdmin) return;
  if (role.name === FULL_ADMIN_ROLE) {
    throw new ForbiddenException("Only a Full Admin can assign the full_admin role");
  }
  assertMayGrantPermissions(
    actor,
    (role.permissions ?? []).map((p) => p.permission.key),
  );
}

export function assertMayGrantPermissions(actor: Actor, keys: readonly string[]): void {
  if (actor.isFullAdmin) return;
  const missing = keys.filter((k) => !actor.permissions.has(k));
  if (missing.length > 0) {
    throw new ForbiddenException("You cannot grant permissions that you do not hold yourself");
  }
}

/** Changing/disabling/deleting an account is allowed only for an account whose authority the actor already covers. */
export function assertMayManageAccount(actor: Actor, target: { roleRecord?: RoleLike | null }): void {
  if (actor.isFullAdmin || !target.roleRecord) return;
  assertMayGrantRole(actor, target.roleRecord);
}
