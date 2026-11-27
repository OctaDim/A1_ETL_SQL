export const TIME_ZONE = "Europe/Minsk";
export const MAX_REPORT_END = "9999-12-30";

export type DateRange = { from: string; to: string };

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timestamp = new Intl.DateTimeFormat("ru-BY", {
  timeZone: TIME_ZONE,
  dateStyle: "medium",
  timeStyle: "short",
});

export function minskDay(now = new Date()): string {
  const parts = Object.fromEntries(calendar.formatToParts(now).map(({ type, value }) => [type, value]));
  return parts.year.padStart(4, "0") + "-" + parts.month + "-" + parts.day;
}

function utcDate(day: string) {
  return new Date(day + "T00:00:00Z");
}

export function minskDayStart(day: string): string {
  const midnight = utcDate(day).getTime();
  const dayMs = 24 * 60 * 60 * 1000;
  let lower = Math.max(Date.parse("0001-01-01T00:00:00Z"), midnight - dayMs);
  let upper = midnight + dayMs;
  // Locate the first instant of the local date using the IANA time zone.
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (minskDay(new Date(middle)) < day) lower = middle + 1;
    else upper = middle;
  }
  return new Date(lower).toISOString();
}

export function monthStart(day: string) {
  return ((/^\d{4}-\d{2}-\d{2}$/.test(day) ? day : minskDay()).slice(0, 7)) + "-01";
}

export function moveMonth(month: string, amount: -1 | 1) {
  const date = utcDate(month);
  date.setUTCMonth(date.getUTCMonth() + amount);
  if (date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  return date.toISOString().slice(0, 10);
}

export function calendarMonth(month: string) {
  const start = utcDate(month);
  const last = utcDate(month);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  const dates = Array.from({ length: last.getUTCDate() }, (_, index) =>
    month.slice(0, 8) + String(index + 1).padStart(2, "0"));
  return { dates, leading: (start.getUTCDay() + 6) % 7, to: moveMonth(month, 1) ?? "9999-12-31" };
}

const monthName = new Intl.DateTimeFormat("ru-BY", { month: "long", year: "numeric", timeZone: "UTC" });
const dayName = new Intl.DateTimeFormat("ru-BY", { dateStyle: "full", timeZone: "UTC" });

export function monthTitle(month: string) {
  return monthName.format(utcDate(month));
}

export function dayTitle(day: string) {
  return dayName.format(utcDate(day));
}

function shiftDay(day: string, days: number) {
  const date = utcDate(day);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function defaultReportDateRange(now = new Date()): DateRange {
  const to = minskDay(now);
  return { from: shiftDay(to, -6), to };
}

export function apiDateRange({ from, to }: DateRange): DateRange {
  return { from, to: shiftDay(to, 1) };
}

export function formatTime(value: string | null | undefined) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : timestamp.format(date);
}
