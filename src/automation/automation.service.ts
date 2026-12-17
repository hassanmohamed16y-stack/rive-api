import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PendingApprovalStatus, WorkflowTrustLevel } from "../generated/prisma/client";
import { AuditLogService } from "../audit-log/audit-log.service";
import { PrismaService } from "../prisma/prisma.service";
import { GetPendingApprovalsQueryDto } from "./dto/get-pending-approvals-query.dto";
import { GetRunsQueryDto } from "./dto/get-runs-query.dto";
import { ToggleWorkflowDto } from "./dto/toggle-workflow.dto";

/**
 * RIV-REV-008: these controls change the dashboard's record only. Nothing here calls n8n, so a toggle does not
 * activate/deactivate the real workflow and an "approved" action is not executed. Every response says so
 * (`controlMode: "metadata_only"`, `appliedToN8n: false`, `executed: false`) and the audit log records it, instead of
 * letting the UI imply that production automation changed.
 */
export const AUTOMATION_CONTROL_MODE = "metadata_only" as const;

@Injectable()
export class AutomationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLogService: AuditLogService,
  ) {}

  async getWorkflows() {
    return this.prisma.workflow.findMany({
      orderBy: { createdAt: "desc" },
    });
  }

  async toggleWorkflow(id: string, userId: string, dto?: ToggleWorkflowDto) {
    const workflow = await this.prisma.workflow.findUnique({
      where: { id },
    });

    if (!workflow) {
      throw new NotFoundException("Workflow not found");
    }

    const newIsActive = dto?.isActive !== undefined ? dto.isActive : !workflow.isActive;

    const updated = await this.prisma.workflow.update({
      where: { id },
      data: { isActive: newIsActive },
    });

    await this.auditLogService.record({
      userId,
      action: "automation.workflow.toggle",
      entityType: "Workflow",
      entityId: id,
      changes: {
        isActive: updated.isActive,
        controlMode: AUTOMATION_CONTROL_MODE,
        appliedToN8n: false,
      },
    });

    return {
      ...updated,
      controlMode: AUTOMATION_CONTROL_MODE,
      appliedToN8n: false,
    };
  }

  async updateTrustLevel(id: string, trustLevel: WorkflowTrustLevel, userId: string) {
    const workflow = await this.prisma.workflow.findUnique({
      where: { id },
    });

    if (!workflow) {
      throw new NotFoundException("Workflow not found");
    }

    const updated = await this.prisma.workflow.update({
      where: { id },
      data: { trustLevel },
    });

    await this.auditLogService.record({
      userId,
      action: "automation.workflow.trust_level_change",
      entityType: "Workflow",
      entityId: id,
      changes: { trustLevel: updated.trustLevel },
    });

    return updated;
  }

  async getRuns(query: GetRunsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const where = query.workflowId ? { workflowId: query.workflowId } : {};

    const [items, total] = await Promise.all([
      this.prisma.automationRun.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: "desc" },
        include: {
          workflow: {
            select: {
              id: true,
              name: true,
            },
          },
        },
      }),
      this.prisma.automationRun.count({ where }),
    ]);

    return {
      data: items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getPendingApprovals(query?: GetPendingApprovalsQueryDto) {
    const where = query?.status ? { status: query.status } : { status: PendingApprovalStatus.pending };

    return this.prisma.pendingApproval.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 200, // P2b-S2-11: never unbounded
      include: {
        workflow: {
          select: {
            id: true,
            name: true,
          },
        },
        resolvedByUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });
  }

  async approvePendingApproval(id: string, userId: string) {
    const approval = await this.prisma.pendingApproval.findUnique({
      where: { id },
    });

    if (!approval) {
      throw new NotFoundException("Pending approval not found");
    }

    if (approval.status !== PendingApprovalStatus.pending) {
      throw new ConflictException("Pending approval has already been resolved");
    }

    // Compare-and-set: of two admins resolving the same approval at once, exactly one wins.
    const claimed = await this.prisma.pendingApproval.updateMany({
      where: { id, status: PendingApprovalStatus.pending },
      data: {
        status: PendingApprovalStatus.approved,
        resolvedAt: new Date(),
        resolvedByUserId: userId,
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException("Pending approval has already been resolved");
    }
    const updated = await this.prisma.pendingApproval.findUniqueOrThrow({
      where: { id },
      include: {
        workflow: {
          select: {
            id: true,
            name: true,
          },
        },
        resolvedByUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    await this.auditLogService.record({
      userId,
      action: "automation.pending_approval.approve",
      entityType: "PendingApproval",
      entityId: id,
      changes: {
        status: updated.status,
        resolvedByUserId: userId,
        executed: false,
        controlMode: AUTOMATION_CONTROL_MODE,
      },
    });

    // "approved" records the decision only; the proposed action is NOT executed by this endpoint.
    return {
      ...updated,
      executed: false,
      controlMode: AUTOMATION_CONTROL_MODE,
    };
  }

  async rejectPendingApproval(id: string, userId: string) {
    const approval = await this.prisma.pendingApproval.findUnique({
      where: { id },
    });

    if (!approval) {
      throw new NotFoundException("Pending approval not found");
    }

    if (approval.status !== PendingApprovalStatus.pending) {
      throw new ConflictException("Pending approval has already been resolved");
    }

    const claimed = await this.prisma.pendingApproval.updateMany({
      where: { id, status: PendingApprovalStatus.pending },
      data: {
        status: PendingApprovalStatus.rejected,
        resolvedAt: new Date(),
        resolvedByUserId: userId,
      },
    });
    if (claimed.count !== 1) {
      throw new ConflictException("Pending approval has already been resolved");
    }
    const updated = await this.prisma.pendingApproval.findUniqueOrThrow({
      where: { id },
      include: {
        workflow: {
          select: {
            id: true,
            name: true,
          },
        },
        resolvedByUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    await this.auditLogService.record({
      userId,
      action: "automation.pending_approval.reject",
      entityType: "PendingApproval",
      entityId: id,
      changes: { status: updated.status, resolvedByUserId: userId },
    });

    return updated;
  }
}
