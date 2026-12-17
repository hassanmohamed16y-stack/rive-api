/**
 * Defence in depth for free text typed by shoppers (reviews). The storefront and the dashboard escape what they show; this makes
 * sure what is STORED is plain text too. Stored data is not rewritten and reading is unchanged, so old rows stay readable.
 *
 * Removes: HTML/XML tags and comments, control characters (new lines kept when allowed), bidi override / isolate marks (they can
 * make Arabic text display as something else), zero-width characters, and runs of spaces. Normalises to NFC and cuts to a length.
 * It does NOT HTML-escape: escaping is the display layer's job, and escaping twice would show "&amp;" to readers.
 */
const TAGS = /<!--[\s\S]*?-->|<\/?[a-zA-Z!?][^>]*>?/g;
const BIDI_AND_ZERO_WIDTH = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

export interface TextInputOptions {
  maxLength: number;
  multiline?: boolean;
}

export function sanitizeUserText(value: unknown, options: TextInputOptions): string {
  if (typeof value !== "string") return "";
  let text = value.normalize("NFC").replace(BIDI_AND_ZERO_WIDTH, "").replace(CONTROL_EXCEPT_NEWLINE, "");
  // Tags may be nested to rebuild themselves after one pass ("<<b>script>"): repeat until stable.
  for (let i = 0; i < 5; i++) {
    const next = text.replace(TAGS, "");
    if (next === text) break;
    text = next;
  }
  text = text.replace(/\r\n?/g, "\n");
  text = options.multiline
    ? text
        .split("\n")
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
    : text.replace(/\s+/g, " ");
  text = text.trim();
  // Cut by code points so a surrogate pair (emoji) is never split.
  const points = Array.from(text);
  return points.length > options.maxLength ? points.slice(0, options.maxLength).join("").trim() : text;
}
