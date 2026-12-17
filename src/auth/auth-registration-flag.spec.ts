import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ForbiddenException } from "@nestjs/common";
import { AuthController, isCustomerRegistrationEnabled } from "./auth.controller";

function build() {
  const service = { register: jest.fn().mockResolvedValue({ id: "u1" }) };
  return { controller: new AuthController(service as never), service };
}

describe("customer registration flag (launch as guest-only)", () => {
  const saved = process.env.CUSTOMER_REGISTRATION_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.CUSTOMER_REGISTRATION_ENABLED;
    else process.env.CUSTOMER_REGISTRATION_ENABLED = saved;
  });

  it("CR-1: closed by default: unset, empty and any other text refuse before the service is called", async () => {
    for (const v of [undefined, "", "false", "1", "yes", "TRUE ish"]) {
      if (v === undefined) delete process.env.CUSTOMER_REGISTRATION_ENABLED;
      else process.env.CUSTOMER_REGISTRATION_ENABLED = v;
      const { controller, service } = build();
      await expect(controller.register({ email: "a@b.c" } as never)).rejects.toBeInstanceOf(ForbiddenException);
      expect(service.register).not.toHaveBeenCalled();
    }
  });

  it("CR-2: the refusal is a 403 with a stable code and an Arabic message that points to guest checkout", async () => {
    delete process.env.CUSTOMER_REGISTRATION_ENABLED;
    const { controller } = build();
    const err = (await controller.register({} as never).catch((e) => e)) as ForbiddenException;
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toMatchObject({ code: "REGISTRATION_CLOSED" });
    expect(JSON.stringify(err.getResponse())).toContain("كضيف");
  });

  it("CR-3: exactly 'true' (any case, trimmed) opens it and the service is called", async () => {
    for (const v of ["true", "TRUE", " True "]) {
      process.env.CUSTOMER_REGISTRATION_ENABLED = v;
      const { controller, service } = build();
      await controller.register({ email: "a@b.c" } as never);
      expect(service.register).toHaveBeenCalledWith({ email: "a@b.c" });
    }
    expect(isCustomerRegistrationEnabled("true")).toBe(true);
    expect(isCustomerRegistrationEnabled(undefined)).toBe(false);
  });

  it("CR-4: sign-in of existing accounts is not behind the flag", () => {
    const src = readFileSync(join(__dirname, "auth.controller.ts"), "utf8");
    expect(src.match(/isCustomerRegistrationEnabled\(/g)).toHaveLength(2); // the definition and the one call in register
  });
});
