import { registerDecorator, ValidationOptions } from "class-validator";

/**
 * Hosts of the browsers' real Web Push services. The server POSTs to the stored endpoint, so an
 * arbitrary https URL would let a caller make the server reach internal services (SSRF).
 */
const PUSH_HOST_SUFFIXES = ["fcm.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com"];

export function isAllowedPushEndpoint(value: unknown): boolean {
  if (typeof value !== "string") return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  if (url.port && url.port !== "443") return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export function IsPushEndpoint(options?: ValidationOptions) {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name: "isPushEndpoint",
      target: object.constructor,
      propertyName,
      options: { message: "endpoint must be a browser Web Push service URL", ...options },
      validator: { validate: (value: unknown) => isAllowedPushEndpoint(value) },
    });
}
