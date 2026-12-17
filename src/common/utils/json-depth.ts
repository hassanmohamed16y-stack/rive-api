/** Deepest nesting allowed in a JSON request body. Real requests here are 4-5 levels deep (an order with its lines). */
export const MAX_JSON_DEPTH = 32;

/**
 * Cheap scan of the raw body (no parsing): the deepest run of [ and { outside strings. A 1 MB body of "[[[[..." is about half a
 * million levels deep and made the validation step overflow the stack (an HTTP 500 and a 5xx alert for one request). Returns the depth.
 */
export function jsonDepth(buffer: Buffer): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < buffer.length; i += 1) {
    const c = buffer[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x5b || c === 0x7b) {
      depth += 1;
      if (depth > max) max = depth;
      if (max > MAX_JSON_DEPTH) return max; // no need to read on
    } else if (c === 0x5d || c === 0x7d) depth -= 1;
  }
  return max;
}

/** Throws the error body-parser uses for an unparsable body, so the existing handler answers 400 "Malformed JSON body". */
export function assertJsonDepth(buffer: Buffer): void {
  if (jsonDepth(buffer) > MAX_JSON_DEPTH) {
    throw Object.assign(new Error("JSON is nested too deeply"), {
      type: "entity.parse.failed",
      status: 400,
      statusCode: 400,
      expose: true,
    });
  }
}
