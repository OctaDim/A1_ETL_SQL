import type { Locale } from "./ui/translations.ts";

type Count = number | null | undefined;

export function acceptanceRateTone(accepted: Count, rowsRead: Count, state: string) {
  if (state === "partial") {
    return rowsRead != null && rowsRead > 0 && accepted === rowsRead ? "warning" : "error";
  }
  if (rowsRead != null && (rowsRead <= 0 || (accepted != null && accepted !== rowsRead))) return "error";
}

export function acceptanceRate(accepted: Count, rowsRead: Count) {
  if (accepted != null && rowsRead != null && rowsRead > 0) return accepted / rowsRead;
}

export function formatAcceptanceRate(accepted: Count, rowsRead: Count, locale: Locale) {
  const share = acceptanceRate(accepted, rowsRead);
  if (share === undefined) return "—";
  const formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 2 });
  const rate = formatter.format(share);
  return share < 1 && rate === formatter.format(1) ? "<" + rate : rate;
}
