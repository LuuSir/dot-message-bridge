import { Buffer } from "node:buffer";
import { SaxesParser } from "saxes";
import { getDocumentProxy } from "unpdf";
import { MediaError } from "./media";
import { openArchive, type Archive, fileLimit } from "./archive";

export interface Selection {
  entry?: string;
  part?: number;
  offset?: number;
  limit?: number;
}
const textLimit = 500000;
function decode(bytes: Buffer) {
  try {
    const bom = bytes.length >= 2 ? bytes.readUInt16LE(0) : 0;
    const text = new TextDecoder(
      bom === 0xfeff ? "utf-16le" : bom === 0xfffe ? "utf-16be" : "utf-8",
      { fatal: true },
    ).decode(bytes);
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) throw new MediaError("binary_file");
    return text;
  } catch {
    throw new MediaError("unsupported_encoding_or_binary");
  }
}

function portion(
  text: string,
  selection: Selection,
  format: string,
  parts = 1,
) {
  const { offset = 0, limit = 6000, part = 1 } = selection;
  if (
    part > parts ||
    offset > text.length ||
    (offset && /[\udc00-\udfff]/.test(text[offset] ?? ""))
  )
    throw new MediaError("invalid_position");
  let end = Math.min(text.length, offset + limit);
  if (end < text.length && /[\udc00-\udfff]/.test(text[end])) end += 1;
  return {
    format,
    part,
    parts,
    offset,
    text: text.slice(offset, end),
    next_offset: end < text.length ? end : null,
    next_part: end === text.length && part < parts ? part + 1 : null,
  };
}

async function pdf(bytes: Buffer, selection: Selection) {
  const part = selection.part ?? 1;
  try {
    const doc = await getDocumentProxy(new Uint8Array(bytes), {
      useWasm: false,
      useWorkerFetch: false,
      disableFontFace: true,
      useSystemFonts: false,
      isOffscreenCanvasSupported: false,
      maxImageSize: 0,
      verbosity: 0,
      enableXfa: false,
    });
    try {
      if (part > doc.numPages) throw new MediaError("invalid_position");
      const page = await doc.getPage(part);
      const reader = page.streamTextContent().getReader();
      let text = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if ("str" in item) {
              text += item.str + (item.hasEOL ? "\n" : "");
              if (text.length > textLimit)
                throw new MediaError("document_text_limit");
            }
          }
        }
      } finally {
        await reader.cancel();
      }
      return {
        ...portion(text.trim(), selection, "pdf", doc.numPages),
        ...(text.trim() ? {} : { warning: "no_text_layer_or_blank_page" }),
      };
    } finally {
      await doc.loadingTask.destroy();
    }
  } catch (e) {
    if (e instanceof MediaError) throw e;
    throw new MediaError(
      e instanceof Error && e.name === "PasswordException"
        ? "pdf_password_required"
        : "invalid_or_unsupported_pdf",
    );
  }
}

// Read only visible text runs or cached spreadsheet values. Never resolve
// relationships, evaluate formulas or expand document-defined entities.
function officeText(
  bytes: Buffer,
  kind: "runs" | "strings" | "sheet",
  strings: string[] = [],
) {
  let text = "",
    cell = "",
    cellType = "",
    cellId = "",
    depth = 0,
    nodes = 0;
  const parser = new SaxesParser();
  const local = (name: string) => name.slice(name.lastIndexOf(":") + 1);
  const stack: string[] = [];
  let skipped = 0;
  parser.on("doctype", () => {
    throw new MediaError("xml_doctype_not_allowed");
  });
  parser.on("opentag", (tag) => {
    const name = local(tag.name);
    if (++depth > 80 || ++nodes > 100000) throw new MediaError("xml_limit");
    stack.push(name);
    if (name === "del" || name === "rPh") skipped++;
    if (kind === "runs") {
      if (!skipped && name === "tab") text += "\t";
      if (!skipped && (name === "br" || name === "cr")) text += "\n";
    } else if (name === "si" || name === "c") {
      cell = "";
      cellType = tag.attributes.t ?? "";
      cellId = tag.attributes.r ?? "";
    }
  });
  const collect = (value: string) => {
    if (skipped) return;
    const name = stack.at(-1);
    if (kind === "runs" && name === "t") text += value;
    else if (kind !== "runs" && (name === "v" || name === "t")) cell += value;
    if (text.length + cell.length > textLimit)
      throw new MediaError("document_text_limit");
  };
  parser.on("text", collect);
  parser.on("cdata", collect);
  parser.on("closetag", () => {
    const name = stack.pop();
    depth--;
    if (name === "del" || name === "rPh") skipped--;
    if (skipped) return;
    if (kind === "runs" && name === "p") text += "\n";
    if (kind === "strings" && name === "si") strings.push(cell);
    if (kind === "sheet") {
      if (name === "c") {
        const value = cellType === "s" ? (strings[Number(cell)] ?? "") : cell;
        text += (cellId ? cellId + "=" : "") + value + "\t";
      }
      if (name === "row") text += "\n";
    }
    if (text.length > textLimit) throw new MediaError("document_text_limit");
  });
  try {
    parser.write(decode(bytes)).close();
  } catch (e) {
    if (e instanceof MediaError) throw e;
    throw new MediaError("invalid_office_xml");
  }
  return text.trim();
}
async function office(archive: Archive, selection: Selection) {
  if (!archive.has("[Content_Types].xml")) return;
  if (archive.has("word/document.xml")) {
    return portion(
      officeText(await archive.read("word/document.xml"), "runs"),
      selection,
      "docx",
    );
  }
  const slides = archive.has("ppt/presentation.xml");
  if (!slides && !archive.has("xl/workbook.xml")) return;
  const pattern = slides
    ? /^ppt\/slides\/slide(\d+)\.xml$/
    : /^xl\/worksheets\/sheet(\d+)\.xml$/;
  const parts = archive.list
    .map((x) => x.name)
    .filter((x) => pattern.test(x))
    .sort(
      (a, b) => Number(a.match(pattern)![1]) - Number(b.match(pattern)![1]),
    );
  const member = parts[(selection.part ?? 1) - 1];
  if (!member) throw new MediaError("invalid_position");
  const strings: string[] = [];
  if (!slides && archive.has("xl/sharedStrings.xml"))
    officeText(await archive.read("xl/sharedStrings.xml"), "strings", strings);
  const text = officeText(
    await archive.read(member),
    slides ? "runs" : "sheet",
    strings,
  );
  return {
    ...portion(text, selection, slides ? "pptx" : "xlsx", parts.length),
    member,
  };
}

export async function readDocument(
  bytes: Buffer,
  name: string,
  selection: Selection = {},
  nested = false,
): Promise<Record<string, unknown>> {
  if (bytes.length > fileLimit) throw new MediaError("file_too_large");
  const zip =
    bytes.length >= 4 &&
    [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0));
  if (!zip && selection.entry !== undefined) throw new MediaError("not_a_zip");
  if (zip) {
    const archive = await openArchive(bytes);
    try {
      const asOffice = await office(archive, selection);
      if (asOffice) {
        if (selection.entry !== undefined)
          throw new MediaError("office_has_no_entry_selector");
        return asOffice;
      }
      if (nested) throw new MediaError("nested_zip_not_allowed");
      const { entry, offset = 0, limit = 50, part } = selection;
      if (entry !== undefined) {
        const content = await readDocument(
          await archive.read(entry),
          entry,
          { offset, limit: selection.limit, part },
          true,
        );
        return { ...content, entry };
      }
      if (part !== undefined || offset > archive.list.length)
        throw new MediaError("invalid_position");
      const end = offset + Math.min(50, limit);
      return {
        format: "zip",
        entries: archive.list.slice(offset, end),
        count: archive.list.length,
        next_offset: end < archive.list.length ? end : null,
      };
    } finally {
      archive.close();
    }
  }
  if (bytes.toString("latin1", 0, 5) === "%PDF-") return pdf(bytes, selection);
  if (
    /\.(docx?|xlsx?|pptx?|zip|pdf|exe|dll|com|rar|7z|gz|bin|apk)$/i.test(name)
  )
    throw new MediaError("invalid_or_unsupported_file");
  return portion(decode(bytes), selection, "text");
}
