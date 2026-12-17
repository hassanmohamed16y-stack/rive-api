import { BadRequestException } from "@nestjs/common";
import { registerDecorator, ValidationOptions } from "class-validator";

/** bcrypt only looks at the first 72 BYTES of a password; anything after is silently ignored (RIV-REV-071). */
export const BCRYPT_MAX_PASSWORD_BYTES = 72;
export const PASSWORD_TOO_LONG_MESSAGE = `Password must be at most ${BCRYPT_MAX_PASSWORD_BYTES} bytes (non-Latin characters count as 2-4 bytes each).`;

export const passwordByteLength = (password: string): number => Buffer.byteLength(password, "utf8");

/** Service-level guard for every place that hashes a new password, whatever the caller. */
export function assertPasswordFitsBcrypt(password: string): void {
  if (passwordByteLength(password) > BCRYPT_MAX_PASSWORD_BYTES) {
    throw new BadRequestException(PASSWORD_TOO_LONG_MESSAGE);
  }
}

/** Class-validator decorator for NEW passwords (register, create, change, reset). Not for login. */
export function MaxPasswordBytes(options?: ValidationOptions): PropertyDecorator {
  return (target, propertyName) =>
    registerDecorator({
      name: "maxPasswordBytes",
      target: target.constructor,
      propertyName: propertyName as string,
      options: { message: PASSWORD_TOO_LONG_MESSAGE, ...options },
      validator: {
        validate: (value: unknown) =>
          typeof value === "string" && passwordByteLength(value) <= BCRYPT_MAX_PASSWORD_BYTES,
      },
    });
}
