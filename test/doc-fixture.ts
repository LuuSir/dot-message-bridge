import { strToU8, zipSync } from "fflate";
export const makeZip = (files: Record<string, string | Uint8Array>) =>
  Buffer.from(
    zipSync(
      Object.fromEntries(
        Object.entries(files).map(([k, v]) => [
          k,
          typeof v === "string" ? strToU8(v) : v,
        ]),
      ),
    ),
  );
export const word = makeZip({
  "[Content_Types].xml": "<Types/>",
  "word/document.xml":
    '<w:document xmlns:w="urn:example"><w:body><w:p><w:r><w:t>点心 &amp; 茶</w:t></w:r></w:p><w:p><w:t>第二段</w:t></w:p></w:body></w:document>',
});
export const sampleZip = makeZip({
  "笔记/说明.md": "你好，龙龙！",
  "lesson.docx": word,
  "data.json": '{"test":10}',
});
export function makePDF() {
  const stream = "BT /F1 12 Tf 50 150 Td (Bridge PDF) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n",
    xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, obj] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += i + 1 + " 0 obj\n" + obj + "\nendobj\n";
  }
  return Buffer.from(
    pdf +
      xref +
      "trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n" +
      pdf.length +
      "\n%%EOF\n",
  );
}
