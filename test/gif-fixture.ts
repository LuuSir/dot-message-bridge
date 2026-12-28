import { Buffer } from "node:buffer";
export type Patch = {
  pixels: number[];
  width?: number;
  x?: number;
  y?: number;
  delay?: number;
  disposal?: number;
  transparent?: number;
  interlace?: boolean;
  local?: boolean;
};
const le = (n: number) => [n & 255, n >> 8];
// Synthetic test data only. Each palette index follows Clear so the code
// width stays three bits. Palette indices denote black, red, green and blue.
export function gif(width: number, height: number, patches: Patch[]) {
  const bytes = [
    ...Buffer.from("GIF89a"),
    ...le(width),
    ...le(height),
    129,
    0,
    0,
    0,
    0,
    0,
    255,
    0,
    0,
    0,
    255,
    0,
    0,
    0,
    255,
    33,
    255,
    11,
    ...Buffer.from("NETSCAPE2.0"),
    3,
    1,
    0,
    0,
    0,
  ];
  for (const patch of patches) {
    const {
      pixels,
      width: w = width,
      x = 0,
      y = 0,
      delay = 0,
      disposal = 1,
      transparent,
      local,
    } = patch;
    if (patch.delay !== undefined)
      bytes.push(
        33,
        249,
        4,
        disposal * 4 + Number(transparent !== undefined),
        ...le(delay),
        transparent ?? 0,
        0,
      );
    bytes.push(
      44,
      ...le(x),
      ...le(y),
      ...le(w),
      ...le(pixels.length / w),
      (patch.interlace ? 64 : 0) | (local ? 129 : 0),
    );
    if (local) bytes.push(0, 0, 0, 255, 255, 255, 0, 255, 0, 0, 0, 255);
    const stream: number[] = [];
    let bits = 0,
      v = 0;
    for (const code of [...pixels.flatMap((i) => [4, i]), 5]) {
      v |= code << bits;
      bits += 3;
      if (bits >= 8) {
        stream.push(v & 255);
        bits -= 8;
        v >>= 8;
      }
    }
    if (bits) stream.push(v);
    bytes.push(2, stream.length, ...stream, 0);
  }
  return Buffer.from([...bytes, 59]);
}
export const animation = gif(2, 1, [
  { pixels: [1, 1], delay: 3 },
  { pixels: [2], width: 1, delay: 4, disposal: 3 },
  { pixels: [3], width: 1, x: 1, delay: 12 },
]);
