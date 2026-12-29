import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";
import { fromBufferPromise, type Entry } from "yauzl";
import { MediaError } from "./media";

export const MiB = 1024 * 1024;
export const fileLimit = 10 * MiB;
const memberLimit = 4 * MiB;

export async function openArchive(data: Buffer) {
  try {
    const zip = await fromBufferPromise(data, {
      strictFileNames: true,
      validateEntrySizes: true,
    });
    if (zip.entryCount > 512) throw new MediaError("zip_too_many_entries");
    const items = new Map<string, Entry>();
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if (
        !name ||
        name.length > 256 ||
        /[\x00-\x1f\x7f\\:\u202a-\u202e\u2066-\u2069]/.test(name) ||
        name
          .replace(/\/$/, "")
          .split("/")
          .some((p) => !p || p === ".." || p === ".") ||
        entry.externalFileAttributes >>> 28 === 10 ||
        items.has(name)
      )
        throw new MediaError("unsafe_zip_entry");
      if (entry.isEncrypted()) throw new MediaError("zip_encrypted");
      total += entry.uncompressedSize;
      if (!Number.isSafeInteger(total) || total > 40 * MiB)
        throw new MediaError("zip_expansion_limit");
      if (!name.endsWith("/")) items.set(name, entry);
    }
    // Only inflate explicitly selected members, never materialize the archive.
    const permitted = (entry: Entry) =>
      entry.canDecodeFileData() &&
      entry.uncompressedSize <= memberLimit &&
      entry.uncompressedSize <= Math.max(65536, entry.compressedSize * 200);
    return {
      list: [...items.values()].map((e) => ({
        name: e.fileName,
        bytes: e.uncompressedSize,
        can_extract: permitted(e),
      })),
      has: (name: string) => items.has(name),
      async read(name: string) {
        const e = items.get(name);
        if (!e) throw new MediaError("zip_entry_not_found");
        if (!permitted(e))
          throw new MediaError("zip_member_limit_or_compression");
        try {
          const stream = await zip.openReadStreamPromise(e);
          const result = Buffer.alloc(e.uncompressedSize);
          let offset = 0;
          for await (const chunk of stream) {
            if (offset + chunk.length > result.length)
              throw new MediaError("zip_expansion_limit");
            result.set(chunk, offset);
            offset += chunk.length;
          }
          if (offset !== result.length || crc32(result) !== e.crc32)
            throw new MediaError("zip_integrity_error");
          return result;
        } catch (e) {
          if (e instanceof MediaError) throw e;
          throw new MediaError("invalid_zip_entry");
        }
      },
      close: () => zip.close(),
    };
  } catch (e) {
    if (e instanceof MediaError) throw e;
    throw new MediaError("invalid_or_unsafe_zip");
  }
}
export type Archive = Awaited<ReturnType<typeof openArchive>>;
