import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync, crc32 } from "node:zlib";
import { parseGif, previewGif } from "../src/gif";
import { animation, gif } from "./gif-fixture";
function read(png: Buffer) {
  assert.equal(png.readUInt32BE(0), 0x89504e47);
  let pos = 8;
  while (pos < png.length) {
    const length = png.readUInt32BE(pos);
    assert.equal(
      png.readUInt32BE(pos + 8 + length),
      crc32(png.subarray(pos + 4, pos + 8 + length)),
    );
    pos += length + 12;
  }
  const stride = 1 + png.readUInt32BE(16) * 4;
  const pixels = inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  return (x: number, y: number) => pixels.readUInt32BE(1 + stride * y + x * 4);
}
const r = 0xff0000ff,
  g = 0x00ff00ff,
  b = 0x0000ffff;
test("GIF variable delays, timeline and restore previous", () => {
  const { timing, png } = previewGif(animation);
  assert.deepEqual(timing.frame_delay_ms, [30, 40, 120]);
  assert.deepEqual(timing.frame_start_ms, [0, 30, 70]);
  assert.equal(timing.duration_ms, 190);
  assert.equal(timing.loop_count, 0);
  const at = read(png!);
  assert.deepEqual(
    [0, 1, 2].map((n) => [at(105 + n * 212, 2), at(106 + n * 212, 2)]),
    [
      [r, r],
      [g, r],
      [r, b],
    ],
  );
  const last = previewGif(animation, 3, 1);
  assert.equal(read(last.png!)(105, 2), r);
  assert.equal(last.timing.next_frame, null);
  assert.equal(previewGif(animation, 1, 2).timing.next_frame, 3);
  assert.equal(previewGif(animation, undefined, 9, true).png, undefined);
});
test("transparency, background disposal, local palette and non-sticky GCE", () => {
  const { timing, png } = previewGif(
    gif(2, 1, [
      { pixels: [1, 1], delay: 50 },
      { pixels: [0, 2], delay: 0, transparent: 0, disposal: 2 },
      { pixels: [1], width: 1, x: 1, local: true },
    ]),
  );
  assert.deepEqual(timing.frame_delay_ms, [500, 0, 0]);
  const at = read(png!);
  assert.deepEqual(
    [0, 1, 2].map((n) => [at(105 + n * 212, 2), at(106 + n * 212, 2)]),
    [
      [r, r],
      [r, g],
      [0, 0xffffffff],
    ],
  );
});
test("interlace passes restore all short rows", () => {
  const at = read(
    previewGif(gif(1, 5, [{ pixels: [1, 1, 3, 2, 2], interlace: true }])).png!,
  );
  assert.deepEqual(
    [2, 3, 4, 5, 6].map((y) => at(105, y)),
    [r, g, b, g, r],
  );
});
test("first and last sampled, consecutive pages and LZW dictionary growth", () => {
  const patches = Array.from({ length: 30 }, (_, i) => ({
    delay: i,
    pixels: [1],
  }));
  const file = gif(1, 1, patches);
  assert.deepEqual(
    previewGif(file).timing.preview_frames.map((f) => f.frame),
    [1, 5, 8, 12, 16, 19, 23, 26, 30],
  );
  assert.deepEqual(
    previewGif(file, 27).timing.preview_frames.map((f) => f.frame),
    [27, 28, 29, 30],
  );
  const same = gif(6, 1, [{ pixels: [1, 1, 1, 1, 1, 1] }]);
  // Clear, red, code 6, code 7, EOI; the final code is four bits.
  const lzw = Buffer.concat([
    same.subarray(0, parseGif(same).frames[0].offset),
    Buffer.from([2, 0x8c, 0x5f, 0, 59]),
  ]);
  const at = read(previewGif(lzw).png!);
  for (let x = 103; x < 109; x++) assert.equal(at(x, 2), r);
});
test("invalid blocks and excessive work fail safely, oversized canvas still gives timing", () => {
  assert.throws(() => previewGif(animation, 0), /out_of_range/);
  assert.throws(() => previewGif(animation, 1, 10), /invalid_count/);
  assert.throws(() => previewGif(animation.subarray(0, -2)), /invalid_gif/);
  assert.throws(
    () => parseGif(gif(1, 1, [{ pixels: [1], x: 1 }])),
    /invalid_gif/,
  );
  assert.throws(
    () => parseGif(gif(1, 1, Array(1001).fill({ pixels: [1] }))),
    /gif_frame_limit/,
  );
  const oversized = gif(65535, 65535, [{ pixels: [1], width: 1, delay: 4 }]);
  assert.equal(previewGif(oversized).png, undefined);
  assert.equal(previewGif(oversized).timing.duration_ms, 40);
  const broken = Buffer.from(animation);
  broken[parseGif(broken).frames[0].offset + 1] = 255;
  assert.equal(previewGif(broken).png, undefined);
});
