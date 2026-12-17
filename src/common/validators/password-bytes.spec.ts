import { BadRequestException } from "@nestjs/common";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { ChangePasswordDto } from "../../auth/dto/change-password.dto";
import { RegisterDto } from "../../auth/dto/register.dto";
import { assertPasswordFitsBcrypt, passwordByteLength } from "./password-bytes";

describe("RIV-REV-071 bcrypt 72-byte password policy", () => {
  const base = "Aa1";
  it("counts bytes, not characters", () => {
    expect(passwordByteLength("a".repeat(72))).toBe(72);
    expect(passwordByteLength("ع".repeat(36))).toBe(72);
    expect(passwordByteLength("ع".repeat(37))).toBe(74);
  });
  it("accepts exactly 72 bytes, rejects 73 (ASCII)", () => {
    expect(() => assertPasswordFitsBcrypt(base + "x".repeat(69))).not.toThrow();
    expect(() => assertPasswordFitsBcrypt(base + "x".repeat(70))).toThrow(BadRequestException);
  });
  it("rejects a short-in-characters but long-in-bytes Arabic password (the silent-truncation case)", () => {
    const pw = base + "ع".repeat(36); // 39 chars, 75 bytes
    expect(pw.length).toBeLessThan(72);
    expect(() => assertPasswordFitsBcrypt(pw)).toThrow(BadRequestException);
  });
  it("the DTOs reject it before reaching the service, and accept a normal one", async () => {
    const long = base + "ع".repeat(36);
    const bad = await validate(plainToInstance(ChangePasswordDto, { currentPassword: "old", newPassword: long }));
    expect(bad.some((e) => e.property === "newPassword")).toBe(true);
    const ok = await validate(
      plainToInstance(ChangePasswordDto, { currentPassword: "old", newPassword: "Passw0rdOK!" }),
    );
    expect(ok).toHaveLength(0);
    const reg = await validate(plainToInstance(RegisterDto, { email: "a@b.co", password: long, fullName: "A B" }));
    expect(reg.some((e) => e.property === "password")).toBe(true);
  });
});
