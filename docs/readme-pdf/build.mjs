import { writeFile } from "node:fs/promises";
import { chromium } from "../../frontend/node_modules/playwright/index.mjs";

const layout = new URL("./layout.html", import.meta.url);
const output = new URL("../../README.PDF", import.meta.url);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });

try {
  const page = await browser.newPage({ viewport: { width: 794, height: 1123 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.emulateMedia({ media: "print" });
  await page.goto(layout.href);
  const pages = await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(Array.from(document.images, (image) => image.decode()));

    return Array.from(document.querySelectorAll(".sheet"), (sheet) => {
      const footer = sheet.querySelector(".folio");
      const content = Array.from(sheet.children).filter((element) => element !== footer);
      const end = Math.max(...content.map((element) => element.getBoundingClientRect().bottom));
      if (!footer || end > footer.getBoundingClientRect().top - 3 || sheet.scrollWidth > sheet.clientWidth + 1) {
        throw new Error("Проверьте вёрстку страницы " + sheet.id);
      }
      return sheet.id;
    });
  });
  if (errors.length || !pages.length) throw new Error(errors.join("\n") || "В макете нет страниц.");

  const pdf = await page.pdf({ format: "A4", preferCSSPageSize: true, printBackground: true, tagged: true, outline: true });
  const text = pdf.toString("latin1");
  const count = text.match(/\/Type\s*\/Page\b/g)?.length;
  if (!text.startsWith("%PDF-") || count !== pages.length) {
    throw new Error("Количество страниц PDF отличается от макета.");
  }

  await writeFile(output, pdf);
  console.log("README.PDF · " + pages.length + " стр.");
} finally {
  await browser.close();
}
