export type SortValue = string | number | null | undefined;
export type SortDirection = "ascending" | "descending";

export function sortTableRows<Row>(rows: Row[], value: (row: Row) => SortValue, direction: SortDirection, locale: string) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  return rows.map((row) => ({ row, value: value(row) })).sort((first, second) => {
    const a = first.value;
    const b = second.value;
    if (a == null || Number.isNaN(a)) return b == null || Number.isNaN(b) ? 0 : 1;
    if (b == null || Number.isNaN(b)) return -1;
    const compared = typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b));
    return direction === "ascending" ? compared : -compared;
  }).map(({ row }) => row);
}
