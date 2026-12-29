import { test } from "node:test";
import assert from "node:assert/strict";
import { readDocument } from "../src/document";
import { fileTool } from "../src/files";
import { normalize } from "../src/qq";
import type { Env } from "../src/common";
import type { Storage } from "../src/storage";
import { makePDF, makeZip, sampleZip, word } from "./doc-fixture";

test("nested signed attachments give opaque file handles without URLs", () => {
  const env = {
    BRIDGE_KEY: "e2".repeat(32),
    QQ_OPENID: "person1",
    app_id: "bot1",
  } as Env;
  const files = new Map();
  const msg = normalize(
    {
      id: "id",
      timestamp: new Date().toISOString(),
      author: { user_openid: env.QQ_OPENID },
      msg_elements: [
        {
          attachments: [
            {
              content_type: "file",
              filename: "notes.zip",
              url: "https://files.qq.com/download?signature=test",
            },
            {
              content_type: "file",
              filename: "notes.pdf",
              url: "https://elsewhere.test/a.pdf",
            },
            { content_type: "file", filename: "notes.xlsx" },
          ],
        },
      ],
    },
    env,
    undefined,
    undefined,
    "direct",
    files,
  )!;
  assert.equal(files.size, 1);
  assert.match(msg.data.attachments[0].file_id!, /^doc_[\w-]{43}$/);
  assert.equal(msg.data.attachments[1].availability, "unsupported");
  assert.equal(msg.data.attachments[2].availability, "missing_url");
  assert.ok(!JSON.stringify(msg).includes("signature=test"));
});
test("paginates text, ZIP listings, selected members and Word paragraphs", async () => {
  const list = await readDocument(sampleZip, "a.zip", { limit: 1 });
  assert.equal(list.count, 3);
  assert.equal(list.next_offset, 1);
  const first = await readDocument(sampleZip, "a.zip", {
    entry: "笔记/说明.md",
    limit: 2,
  });
  assert.equal(first.text, "你好");
  assert.equal(first.next_offset, 2);
  assert.equal(
    (
      await readDocument(sampleZip, "a.zip", {
        entry: "笔记/说明.md",
        offset: 2,
      })
    ).text,
    "，龙龙！",
  );
  assert.equal(
    (await readDocument(sampleZip, "a.zip", { entry: "lesson.docx" })).text,
    "点心 & 茶\n第二段",
  );
  assert.equal((await readDocument(word, "a.docx")).format, "docx");
  assert.equal(
    (
      await readDocument(Buffer.from("PK你好🌟!"), "n.md", {
        offset: 4,
        limit: 1,
      })
    ).text,
    "🌟",
  );
});
test("real PDF text layer, ordered slides and cached spreadsheet values", async () => {
  assert.equal((await readDocument(makePDF(), "a.pdf")).text, "Bridge PDF");
  const slides = makeZip({
    "[Content_Types].xml": "<Types/>",
    "ppt/presentation.xml": "<ppt/>",
    "ppt/slides/slide10.xml": "<p><t>last</t></p>",
    "ppt/slides/slide2.xml": "<p><t>first</t></p>",
  });
  assert.equal((await readDocument(slides, "a.pptx")).text, "first");
  assert.equal(
    (await readDocument(slides, "a.pptx", { part: 2 })).text,
    "last",
  );
  const xlsx = makeZip({
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": "<workbook/>",
    "xl/sharedStrings.xml": "<sst><si><t>数量</t></si></sst>",
    "xl/worksheets/sheet1.xml":
      '<sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>6*7</f><v>42</v></c></row></sheetData>',
  });
  assert.equal((await readDocument(xlsx, "a.xlsx")).text, "A1=数量\tB1=42");
});
test("archive and XML bounds, traversal, unsupported binaries, nesting, integrity", async () => {
  await assert.rejects(readDocument(makeZip({ "../a": "x" }), "a.zip"));
  await assert.rejects(
    readDocument(sampleZip, "a.zip", { entry: "../a" }),
    /entry_not_found/,
  );
  await assert.rejects(
    readDocument(makeZip({ "a.zip": sampleZip }), "b.zip", { entry: "a.zip" }),
    /nested_zip/,
  );
  await assert.rejects(
    readDocument(makeZip({ "a.md": Buffer.alloc(200000) }), "a.zip", {
      entry: "a.md",
    }),
    /limit/,
  );
  await assert.rejects(readDocument(Buffer.from([1, 0, 2]), "a.md"), /binary/);
  const corrupt = Buffer.from(sampleZip),
    pos = corrupt.indexOf(Buffer.from([80, 75, 1, 2]));
  corrupt[pos + 16] ^= 1;
  await assert.rejects(
    readDocument(corrupt, "a.zip", { entry: "笔记/说明.md" }),
    /integrity/,
  );
  corrupt[pos + 8] |= 1;
  await assert.rejects(readDocument(corrupt, "a.zip"), /encrypted/);
  await assert.rejects(
    readDocument(
      makeZip({
        "[Content_Types].xml": "<Types/>",
        "word/document.xml": "<!DOCTYPE r><r/>",
      }),
      "a.docx",
    ),
    /doctype/,
  );
});
test("no arbitrary URL, malformed selection, stale file or cross-owner access", async () => {
  const db = {
    env: { BRIDGE_KEY: "aa".repeat(32) },
    count() {},
    get() {},
  } as unknown as Storage;
  const file_id = "doc_" + "a".repeat(43);
  for (const bad of [
    { url: "https://test.invalid" },
    { part: 0 },
    { limit: 12001 },
    { entry: null },
    { offset: -1 },
    { file_id: "../" },
  ])
    assert.equal(
      (await fileTool(db, { file_id, ...bad })).content[0].text,
      "invalid_parameters",
    );
  assert.equal(
    (await fileTool(db, { file_id })).content[0].text,
    "file_expired_or_not_found",
  );
});
