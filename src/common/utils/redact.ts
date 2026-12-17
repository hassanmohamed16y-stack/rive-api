/**
 * RIV-REV-063: secrets must not reach logs, alert e-mails, Sentry or error responses.
 * Query values of credential-like parameters are replaced; the rest of the URL stays useful for debugging.
 */
export const REDACTED = "[REDACTED]";

const SENSITIVE_PARAM =
  /(^|[._-])(verify[_-]?token|token|hmac|secret|password|passwd|pwd|code|otp|api[_-]?key|key|signature|sig|authorization|auth|session|credential|guest[_-]?access[_-]?token)$/i;

// P3-8 / S2-19: camelCase names (accessToken, refreshToken, apiKey, clientSecret). Case-sensitive on purpose, so
// "monkey" or "postcode" are not caught.
const SENSITIVE_CAMEL = /[a-z0-9](Token|Secret|Password|Passwd|Key|Signature|Authorization|Credential|Otp|Hmac)$/;

export function isSensitiveParam(name: string): boolean {
  const n = name.trim();
  return SENSITIVE_PARAM.test(n) || SENSITIVE_CAMEL.test(n);
}

/** "/x?hub.verify_token=abc&page=2" -> "/x?hub.verify_token=[REDACTED]&page=2". Never throws. */
export function redactUrl(url: string | undefined | null): string {
  if (!url) return "";
  const q = url.indexOf("?");
  if (q < 0) return url;
  const hashAt = url.indexOf("#", q);
  const query = url.slice(q + 1, hashAt < 0 ? undefined : hashAt);
  const rest = hashAt < 0 ? "" : "#" + REDACTED; // a fragment can carry a token too; it never reaches a server anyway
  const redacted = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name);
      } catch {
        /* keep raw */
      }
      return isSensitiveParam(name) ? `${pair.slice(0, eq)}=${REDACTED}` : pair;
    })
    .join("&");
  return `${url.slice(0, q)}?${redacted}${rest}`;
}

/** Strips obvious bearer tokens / JWTs / token=... fragments from free text (error messages, stacks). */
export function redactText(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, REDACTED)
    .replace(
      /((?:verify[_-]?token|token|secret|password|api[_-]?key|hmac)["']?\s*[=:]\s*["']?)[^\s"'&,;]{4,}/gi,
      `$1${REDACTED}`,
    );
}
