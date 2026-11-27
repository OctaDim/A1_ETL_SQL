import type { Locale } from "./ui/translations.ts";

type Count = number | null | undefined;

export function isAcceptanceRateError(accepted: Count, rowsRead: Count, state: string) {
  return state === "partial" || (rowsRead != null && (rowsRead <= 0 || (accepted != null && accepted !== rowsRead)));
}

export function formatAcceptanceRate(accepted: Count, rowsRead: Count, locale: Locale) {
  if (accepted == null || rowsRead == null || rowsRead <= 0) return "—";
  const formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const rate = formatter.format(accepted / rowsRead);
  return accepted < rowsRead && rate === formatter.format(1) ? "<" + rate : rate;
}
