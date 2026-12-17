import { detectImageMime } from "./image-signature";

const pad = (bytes: number[], to = 16) =>
  Uint8Array.from([...bytes, ...new Array(Math.max(0, to - bytes.length)).fill(0)]);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe("detectImageMime", () => {
  it("detects JPEG", () => expect(detectImageMime(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg"));

  it("detects PNG", () =>
    expect(detectImageMime(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png"));

  it("detects WEBP", () =>
    expect(detectImageMime(pad([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WEBP")]))).toBe("image/webp"));

  it("rejects RIFF files that are not WEBP (e.g. WAV/AVI)", () => {
    expect(detectImageMime(pad([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("WAVE")]))).toBeUndefined();
    expect(detectImageMime(pad([...ascii("RIFF"), 1, 2, 3, 4, ...ascii("AVI ")]))).toBeUndefined();
  });

  it("rejects GIF, SVG, HTML, PDF and executables", () => {
    expect(detectImageMime(pad(ascii("GIF89a")))).toBeUndefined();
    expect(detectImageMime(pad(ascii('<svg xmlns="x">')))).toBeUndefined();
    expect(detectImageMime(pad(ascii("<html><script>")))).toBeUndefined();
    expect(detectImageMime(pad(ascii("%PDF-1.7")))).toBeUndefined();
    expect(detectImageMime(pad([0x4d, 0x5a, 0x90, 0x00]))).toBeUndefined();
  });

  it("rejects a PNG header with one wrong byte", () => {
    expect(detectImageMime(pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]))).toBeUndefined();
  });

  it("rejects too-short, empty and missing buffers", () => {
    expect(detectImageMime(undefined)).toBeUndefined();
    expect(detectImageMime(new Uint8Array(0))).toBeUndefined();
    expect(detectImageMime(Uint8Array.from([0xff, 0xd8, 0xff]))).toBeUndefined();
  });

  it("works on a Node Buffer too", () => {
    expect(detectImageMime(Buffer.from(pad([0xff, 0xd8, 0xff, 0xdb])))).toBe("image/jpeg");
  });
});
