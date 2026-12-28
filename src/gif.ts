import { Buffer } from "node:buffer";
import { deflateSync, crc32 } from "node:zlib";

// GIF89a uses hundredths of a second. Do not substitute a browser's minimum
// delay for a stored zero, or apply one frame's control block to the next.
export class GifError extends Error {}
function check(valid: unknown, code = "invalid_gif"): asserts valid {
  if (!valid) throw new GifError(code);
}
type Frame = {
  x: number;
  y: number;
  w: number;
  h: number;
  delay: number;
  disposal: number;
  transparent: number;
  interlaced: boolean;
  colors: Uint32Array;
  bits: number;
  offset: number;
};
const noControl = { delay: 0, disposal: 0, transparent: -1 };

export function parseGif(buf: Buffer) {
  let pos = 0;
  function take(n: number) {
    const start = pos;
    pos += n;
    check(pos <= buf.length);
    return start;
  }
  const byte = () => buf[take(1)];
  const word = () => buf.readUInt16LE(take(2));
  function palette(flags: number) {
    if (!(flags & 128)) return;
    const colors = new Uint32Array(2 << (flags & 7));
    for (let i = 0; i < colors.length; i++)
      colors[i] = (byte() << 24) | (byte() << 16) | (byte() << 8) | 255;
    return colors;
  }
  function skipBlocks() {
    let n;
    while ((n = byte())) take(n);
  }
  check(/^GIF8[79]a$/.test(buf.toString("latin1", 0, 6)));
  take(6);
  const width = word(),
    height = word(),
    packed = byte(),
    bg = byte();
  check(width && height);
  byte(); // pixel aspect ratio
  const global = palette(packed);
  let control = noControl;
  let loopCount: number | null = null;
  const frames: Frame[] = [];
  const starts: number[] = [];
  let duration = 0;
  for (;;) {
    const block = byte();
    if (block === 0x3b) break;
    if (block === 0x21) {
      const tag = byte();
      if (tag === 0xf9) {
        check(byte() === 4);
        const flags = byte(),
          delay = word() * 10,
          index = byte();
        check(byte() === 0);
        control = {
          delay,
          disposal: (flags >> 2) & 7,
          transparent: flags & 1 ? index : -1,
        };
      } else {
        if (
          tag === 0xff &&
          buf[pos] === 11 &&
          ["NETSCAPE2.0", "ANIMEXTS1.0"].includes(
            buf.toString("latin1", pos + 1, pos + 12),
          ) &&
          buf[pos + 12] === 3 &&
          buf[pos + 13] === 1 &&
          pos + 16 < buf.length
        )
          loopCount = buf.readUInt16LE(pos + 14);
        if (tag === 1) control = noControl; // a plain-text graphic consumes a GCE
        skipBlocks();
      }
      continue;
    }
    check(block === 0x2c);
    check(frames.length < 1000, "gif_frame_limit");
    const x = word(),
      y = word(),
      w = word(),
      h = word(),
      flags = byte();
    check(w && h && x + w <= width && y + h <= height);
    const colors = palette(flags) ?? global;
    const bits = byte();
    check(colors && bits >= 2 && bits <= 8);
    frames.push({
      x,
      y,
      w,
      h,
      interlaced: !!(flags & 64),
      colors,
      bits,
      offset: pos,
      ...control,
    });
    starts.push(duration);
    duration += control.delay;
    control = noControl;
    skipBlocks();
  }
  check(frames.length);
  const background = global?.[bg] ?? 0;
  return {
    buf,
    width,
    height,
    frames,
    starts,
    duration,
    loopCount,
    background,
  };
}
type Gif = ReturnType<typeof parseGif>;

// Decode only the current patch. A 12-bit dictionary is reset on Clear.
// Reject out-of-range references and writes beyond the declared rectangle.
function pixels(buf: Buffer, frame: Frame) {
  const { bits, w, h } = frame;
  const out = new Uint8Array(w * h),
    parent = new Uint16Array(4096),
    suffix = new Uint8Array(4096),
    stack = new Uint8Array(4097);
  const clear = 1 << bits,
    end = clear + 1;
  let pos = frame.offset,
    remaining = 0,
    accum = 0,
    available = 0,
    used = 0;
  let size = bits + 1,
    next = end + 1,
    previous = -1,
    first = 0;
  while (used < out.length) {
    while (available < size) {
      if (!remaining) {
        remaining = buf[pos++];
        check(remaining);
      }
      accum |= buf[pos++] << available;
      remaining--;
      available += 8;
    }
    const code = accum & ((1 << size) - 1);
    accum >>>= size;
    available -= size;
    if (code === clear) {
      next = end + 1;
      size = bits + 1;
      previous = -1;
      continue;
    }
    check(code !== end && (code < next || (code === next && previous >= 0)));
    let n = 0,
      index = code;
    if (index === next) {
      stack[n++] = first;
      index = previous;
    }
    while (index > end) {
      stack[n++] = suffix[index];
      index = parent[index];
    }
    check(index < clear && used + n < out.length);
    first = index;
    out[used++] = index;
    while (n) out[used++] = stack[--n];
    if (previous >= 0 && next < 4096) {
      parent[next] = previous;
      suffix[next++] = first;
      if (next === 1 << size && size < 12) size++;
    }
    previous = code;
  }
  return out;
}

// A frame may replace only a small rectangle. Composite even unsampled
// patches, restoring the affected rectangle *after* taking its snapshot.
function composite(
  gif: Gif,
  selected: number[],
  visit: (canvas: Uint32Array, i: number) => void,
) {
  const { width, height, frames, background } = gif;
  const last = selected.at(-1)!;
  check(
    width <= 4096 && height <= 4096 && width * height <= 4_000_000,
    "gif_canvas_limit",
  );
  let work = 0;
  for (let i = 0; i <= last; i++) {
    const f = frames[i];
    work += f.w * f.h * (f.disposal === 3 ? 3 : 1);
  }
  check(work <= 32_000_000, "gif_decode_limit");
  const canvas = new Uint32Array(width * height);
  if (frames[0].transparent < 0) canvas.fill(background);
  let chosen = 0;
  for (let i = 0; i <= last; i++) {
    const f = frames[i],
      { x, y, w, h, colors, transparent, disposal } = f;
    const indices = pixels(gif.buf, f);
    const prior = disposal === 3 ? new Uint32Array(w * h) : null;
    let p = 0;
    const row = (r: number) => {
      const start = (r + y) * width + x;
      if (prior) prior.set(canvas.subarray(start, start + w), r * w);
      for (let j = 0; j < w; j++) {
        const color = indices[p++];
        if (color === transparent) continue;
        if (color >= colors.length) throw new GifError("invalid_gif");
        canvas[start + j] = colors[color];
      }
    };
    if (f.interlaced) {
      for (const [from, stride] of [
        [0, 8],
        [4, 8],
        [2, 4],
        [1, 2],
      ])
        for (let r = from; r < h; r += stride) row(r);
    } else for (let r = 0; r < h; r++) row(r);
    if (i === selected[chosen]) visit(canvas, chosen++);
    if (disposal === 2 || prior)
      for (let r = 0; r < h; r++) {
        const start = (r + y) * width + x;
        if (prior) canvas.set(prior.subarray(r * w, r * w + w), start);
        else canvas.fill(transparent < 0 ? background : 0, start, start + w);
      }
  }
}

function pngChunk(type: string, bytes: Buffer) {
  const chunk = Buffer.alloc(12 + bytes.length);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(type, 4);
  bytes.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
function png(width: number, height: number, raw: Buffer) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6; // RGBA, 8-bit, non-interlaced
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw, { level: 2 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Tiny 3x5 glyphs keep captions portable on Workers without fonts or canvas.
const glyphs: Record<string, number[]> = {
  "0": [7, 5, 5, 5, 7],
  "1": [2, 6, 2, 2, 7],
  "2": [7, 1, 7, 4, 7],
  "3": [7, 1, 7, 1, 7],
  "4": [5, 5, 7, 1, 1],
  "5": [7, 4, 7, 1, 7],
  "6": [7, 4, 7, 5, 7],
  "7": [7, 1, 2, 2, 2],
  "8": [7, 5, 7, 5, 7],
  "9": [7, 5, 7, 1, 7],
  "#": [5, 7, 5, 7, 5],
  "+": [0, 2, 7, 2, 0],
  m: [0, 0, 7, 7, 5],
  s: [0, 3, 4, 2, 6],
  " ": [0, 0, 0, 0, 0],
};

function sheet(gif: Gif, selected: number[]) {
  const columns = Math.min(3, selected.length);
  const edge = selected.length === 1 ? 640 : 240;
  const scale = Math.min(1, edge / Math.max(gif.width, gif.height));
  const w = Math.max(1, Math.round(gif.width * scale)),
    h = Math.max(1, Math.round(gif.height * scale));
  const tile = Math.max(208, w) + 4,
    rows = Math.ceil(selected.length / columns);
  const width = columns * tile,
    height = rows * (h + 28),
    stride = 1 + 4 * width;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++)
    raw.fill(Buffer.from([19, 29, 45, 255]), stride * y + 1, stride * (y + 1));
  composite(gif, selected, (canvas, slot) => {
    const i = selected[slot],
      left = (slot % columns) * tile,
      top = Math.floor(slot / columns) * (h + 28);
    const offset = left + Math.floor((tile - w) / 2);
    for (let y = 0; y < h; y++) {
      const row = Math.floor(((y + 0.5) * gif.height) / h) * gif.width;
      let dst = stride * (top + 2 + y) + 1 + 4 * offset;
      for (let x = 0; x < w; x++, dst += 4) {
        const pixel = canvas[row + Math.floor(((x + 0.5) * gif.width) / w)];
        raw.writeUInt32BE(pixel, dst);
      }
    }
    const label =
      "#" + (i + 1) + "  " + gif.starts[i] + " +" + gif.frames[i].delay + " ms";
    const size = label.length * 8 <= tile - 10 ? 2 : 1;
    let x0 = left + Math.floor((tile - label.length * 4 * size) / 2);
    for (const char of label) {
      for (let y = 0; y < 5 * size; y++)
        for (let x = 0; x < 3 * size; x++) {
          if (glyphs[char][Math.floor(y / size)] & (4 >> Math.floor(x / size)))
            raw.writeUInt32BE(
              0xa6f3edff,
              stride * (top + h + 8 + y) + 1 + 4 * (x0 + x),
            );
        }
      x0 += 4 * size;
    }
  });
  return png(width, height, raw);
}

export function previewGif(
  buf: Buffer,
  start?: number,
  count = 9,
  timingOnly = false,
) {
  const gif = parseGif(buf);
  const { frames, starts, width, height, duration, loopCount } = gif;
  check(
    start === undefined ||
      (Number.isInteger(start) && start >= 1 && start <= frames.length),
    "gif_frame_out_of_range",
  );
  check(Number.isInteger(count) && count >= 1 && count <= 9, "invalid_count");
  const n = Math.min(count, frames.length - (start ?? 1) + 1);
  const selected = timingOnly
    ? []
    : Array.from({ length: n }, (_, i) =>
        start !== undefined
          ? start - 1 + i
          : Math.round((i * (frames.length - 1)) / Math.max(1, n - 1)),
      );
  const timing = {
    format: "gif",
    width,
    height,
    frame_count: frames.length,
    duration_ms: duration,
    loop_count: loopCount,
    frame_start_ms: starts,
    frame_delay_ms: frames.map((f) => f.delay),
    preview_frames: selected.map((i) => ({
      frame: i + 1,
      start_ms: starts[i],
      delay_ms: frames[i].delay,
    })),
    next_frame:
      start !== undefined && start + n <= frames.length ? start + n : null,
  };
  if (timingOnly) return { timing };
  try {
    return { timing, png: sheet(gif, selected) };
  } catch (e) {
    if (!(e instanceof GifError)) throw e;
    return {
      timing: { ...timing, preview_frames: [], preview_error: e.message },
    };
  }
}
