import PdfPrinter from "pdfmake";
import fonts from "pdfmake/build/vfs_fonts.js";
import type { Content, TDocumentDefinitions } from "pdfmake/interfaces.js";
import type { ReportDocument } from "./report-data.ts";

function csvCell(value: string | number | null | undefined) {
  let text = String(value ?? "");
  // Quoting CSV delimiters alone does not prevent spreadsheet formulas.
  if (typeof value === "string" && /^(?:\s*[=+\-@]|[\t\r\n])/.test(value)) text = "'" + text;
  return '"' + text.replaceAll('"', '""') + '"';
}

export function renderCsv(document: ReportDocument) {
  const single = document.sections.length === 1;
  const width = Math.max(...document.sections.map((section) => section.columns.length));
  const lines = document.sections.flatMap(({ title, columns, rows }) =>
    [columns, ...rows].map((row) => {
      const cells = Array.from({ length: width }, (_, index) => row[index]);
      return (single ? cells : [title, ...cells]).map(csvCell).join(",");
    }));
  return Buffer.from("\uFEFF" + lines.join("\r\n") + "\r\n", "utf8");
}

export async function renderPdf(document: ReportDocument) {
  const printer = new PdfPrinter({
    Roboto: {
      normal: Buffer.from(fonts["Roboto-Regular.ttf"], "base64"),
      bold: Buffer.from(fonts["Roboto-Medium.ttf"], "base64"),
    },
  });
  const content: Content[] = [
    { text: document.title, fontSize: 17, bold: true },
    { text: document.context, margin: [0, 3, 0, 7] },
  ];
  const definition: TDocumentDefinitions = {
    pageSize: "A4",
    pageOrientation: "landscape",
    defaultStyle: { font: "Roboto", fontSize: 9 },
    info: { title: document.title },
    content,
  };

  for (const section of document.sections) {
    content.push({ text: section.title, fontSize: 11, bold: true, margin: [0, 8, 0, 3] });
    content.push({
      layout: "lightHorizontalLines",
      table: {
        headerRows: 1,
        widths: section.columns.map(() => (100 / section.columns.length) + "%"),
        body: [
          section.columns.map((text) => ({ text, bold: true })),
          ...section.rows.map((row) => row.map((value) => String(value ?? "—"))),
        ],
      },
    });
  }

  const pdf = printer.createPdfKitDocument(definition);
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("error", reject);
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.end();
  });
}
