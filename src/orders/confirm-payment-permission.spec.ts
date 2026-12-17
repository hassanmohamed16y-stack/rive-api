import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { OrderStatus } from "../generated/prisma/client";
import { DEFAULT_ROLES } from "../../prisma/staff-policy";
import { PermissionsGuard } from "../auth/permissions.guard";
import { PERMISSIONS_KEY } from "../auth/permissions.decorator";
import { AdminOrdersController } from "./admin-orders.controller";

/** E1: marking an order as paid is its own permission (orders.confirm_payment), not part of orders.update_status. */
describe("orders.confirm_payment", () => {
  const reflector = new Reflector();
  const required = (method: keyof AdminOrdersController): string[] =>
    reflector.get<string[]>(PERMISSIONS_KEY, AdminOrdersController.prototype[method] as never);

  const ordersService = {
    transitionStatus: jest.fn().mockResolvedValue({}),
    createManual: jest.fn().mockResolvedValue({}),
    confirmTransferPayment: jest.fn(),
    markCodCollected: jest.fn(),
  };
  const controller = new AdminOrdersController(ordersService as never, {} as never, {} as never);
  const asUser = (roleName: string, permissions: string[]) => ({ user: { id: "u1", roleName, permissions } }) as never;
  beforeEach(() => jest.clearAllMocks());

  it("the two payment-confirming routes require the new permission, and only it", () => {
    expect(required("confirmTransfer")).toEqual(["orders.confirm_payment"]);
    expect(required("markCodCollected")).toEqual(["orders.confirm_payment"]);
  });

  it("the route guard refuses a role that only has update_status on both routes, and lets the holder through", () => {
    const guard = new PermissionsGuard(reflector);
    const ctx = (user: unknown, m: keyof AdminOrdersController) =>
      ({
        getHandler: () => AdminOrdersController.prototype[m],
        getClass: () => AdminOrdersController,
        switchToHttp: () => ({ getRequest: () => ({ user }) }),
      }) as never;
    for (const m of ["confirmTransfer", "markCodCollected"] as const) {
      const sales = { id: "s", role: "ADMIN", roleName: "sales", permissions: ["orders.view", "orders.update_status"] };
      expect(() => guard.canActivate(ctx(sales, m))).toThrow(ForbiddenException);
      const holder = { ...sales, roleName: "custom", permissions: ["orders.confirm_payment"] };
      expect(guard.canActivate(ctx(holder, m))).toBe(true);
    }
  });

  it("status change to PAID needs the permission; other statuses still need only update_status", async () => {
    const sales = asUser("sales", ["orders.update_status"]);
    await expect(controller.updateStatus("o1", { status: OrderStatus.PAID } as never, sales)).rejects.toThrow(
      ForbiddenException,
    );
    expect(ordersService.transitionStatus).not.toHaveBeenCalled();
    await controller.updateStatus("o1", { status: OrderStatus.SHIPPED } as never, sales);
    await controller.updateStatus("o1", { status: OrderStatus.PAID } as never, asUser("x", ["orders.confirm_payment"]));
    await controller.updateStatus("o1", { status: OrderStatus.PAID } as never, asUser("full_admin", []));
    expect(ordersService.transitionStatus).toHaveBeenCalledTimes(3);
  });

  it("a manual order recorded as already paid needs the permission; an unpaid one does not", async () => {
    const sales = asUser("sales", ["orders.create"]);
    await expect(controller.createManual({ paid: true } as never, sales)).rejects.toThrow(ForbiddenException);
    expect(ordersService.createManual).not.toHaveBeenCalled();
    await controller.createManual({ paid: false } as never, sales);
    await controller.createManual({ paid: true } as never, asUser("full_admin", []));
    expect(ordersService.createManual).toHaveBeenCalledTimes(2);
  });

  it("default roles: only full_admin (null = whole catalogue) holds it; sales and support do not", () => {
    for (const r of DEFAULT_ROLES) {
      if (r.permissionKeys) expect(r.permissionKeys).not.toContain("orders.confirm_payment");
      else expect(r.name).toBe("full_admin");
    }
  });
});
