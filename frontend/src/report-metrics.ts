import type { Locale } from "./ui/translations.ts";

export function formatAcceptanceRate(accepted: number, rowsRead: number, locale: Locale) {
  if (rowsRead <= 0) return "—";
  const formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const rate = formatter.format(accepted / rowsRead);
  return accepted < rowsRead && rate === formatter.format(1) ? "<" + rate : rate;
}
