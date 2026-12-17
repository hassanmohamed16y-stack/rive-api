import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { AuditLogService } from "../audit-log/audit-log.service";
import { CreateInternalNoteDto } from "./dto/create-internal-note.dto";
import { UpdateInternalNoteDto } from "./dto/update-internal-note.dto";

/** P2b-S2-12: the only things an internal note can be attached to (the dashboard uses exactly these two). */
export const INTERNAL_NOTE_ENTITY_TYPES = ["Order", "User"] as const;
export type InternalNoteEntityType = (typeof INTERNAL_NOTE_ENTITY_TYPES)[number];
/** Notes list cap: one entity never needs more, and the list is not paginated. */
export const INTERNAL_NOTES_MAX = 200;

export interface NoteActor {
  roleName?: string;
  permissions?: readonly string[];
}

/**
 * P2b-S2-12: the route-level permission (orders.view / orders.notes) is the floor. A note about a CUSTOMER (entityType
 * "User") also needs the customer permission for the same kind of action, so order staff cannot read or edit customer notes.
 */
export function assertMayUseNotesFor(actor: NoteActor | undefined, entityType: string, mode: "read" | "write") {
  if (entityType !== "User") return;
  const needed = mode === "read" ? "customers.view" : "customers.edit";
  if (actor?.roleName === "full_admin" || (actor?.permissions ?? []).includes(needed)) return;
  throw new ForbiddenException(`Customer notes need the ${needed} permission`);
}

@Injectable()
export class InternalNotesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async create(dto: CreateInternalNoteDto, createdById?: string, actor?: NoteActor) {
    assertMayUseNotesFor(actor, dto.entityType, "write");
    const note = await this.prisma.internalNote.create({
      data: {
        content: dto.content,
        entityType: dto.entityType,
        entityId: dto.entityId,
        createdById: createdById ?? null,
      },
      include: {
        createdBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    await this.auditLogService.record({
      userId: createdById,
      action: "internal_note.create",
      entityType: dto.entityType,
      entityId: dto.entityId,
      changes: dto,
    });

    return note;
  }

  async findAll(entityType: string, entityId: string, actor?: NoteActor) {
    assertMayUseNotesFor(actor, entityType, "read");
    return this.prisma.internalNote.findMany({
      where: { entityType, entityId },
      take: INTERNAL_NOTES_MAX,
      include: {
        createdBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async findOne(id: string, actor?: NoteActor) {
    const note = await this.prisma.internalNote.findUnique({
      where: { id },
      include: {
        createdBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    if (!note) {
      throw new NotFoundException(`Internal note ${id} not found`);
    }
    assertMayUseNotesFor(actor, note.entityType, "read");

    return note;
  }

  async update(id: string, dto: UpdateInternalNoteDto, actorUserId?: string, actor?: NoteActor) {
    const existing = await this.prisma.internalNote.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Internal note ${id} not found`);
    }
    assertMayUseNotesFor(actor, existing.entityType, "write");

    const updated = await this.prisma.internalNote.update({
      where: { id },
      data: {
        ...(dto.content ? { content: dto.content } : {}),
      },
      include: {
        createdBy: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "internal_note.update",
      entityType: existing.entityType,
      entityId: existing.entityId,
      changes: dto,
    });

    return updated;
  }

  async remove(id: string, actorUserId?: string, actor?: NoteActor) {
    const existing = await this.prisma.internalNote.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new NotFoundException(`Internal note ${id} not found`);
    }
    assertMayUseNotesFor(actor, existing.entityType, "write");

    await this.prisma.internalNote.delete({
      where: { id },
    });

    await this.auditLogService.record({
      userId: actorUserId,
      action: "internal_note.delete",
      entityType: existing.entityType,
      entityId: existing.entityId,
      changes: { deleted: true },
    });

    return { success: true };
  }
}
