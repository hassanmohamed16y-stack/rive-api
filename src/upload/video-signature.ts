export type SupportedVideoMime = "video/mp4" | "video/webm";

/**
 * Detects MP4 / WEBM purely from the file's leading bytes, so a renamed file
 * of another type is rejected before it reaches Cloudinary.
 */
export function detectVideoMime(buffer: Uint8Array | undefined): SupportedVideoMime | undefined {
  if (!buffer || buffer.length < 12) return undefined;

  // ISO base media (MP4/MOV family): bytes 4..7 are "ftyp".
  const ascii = String.fromCharCode(...Array.from(buffer.slice(4, 8)));
  if (ascii === "ftyp") return "video/mp4";

  // Matroska/WebM EBML header.
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return "video/webm";
  }

  return undefined;
}
