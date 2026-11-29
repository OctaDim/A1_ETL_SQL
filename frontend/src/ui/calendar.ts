import type { Locale } from "./translations";

export const TIME_ZONE = "Europe/Minsk";
export const MAX_REPORT_END = "9999-12-30";

export type DateRange = { from: string; to: string };

const calendar = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const timestamp = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

const months = {
  ru: new Intl.DateTimeFormat("ru-BY", { month: "long", year: "numeric", timeZone: "UTC" }),
  en: new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }),
};

export function displayDate(iso: string, locale: Locale): string {
  return iso && locale === "ru" ? iso.split("-").reverse().join("-") : iso;
}

export function parseDateInput(input: string): string | undefined {
  const text = input.trim();
  const iso = /^\d{2}-\d{2}-\d{4}$/.test(text) ? text.split("-").reverse().join("-") : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso.startsWith("0000")) return undefined;
  const date = utcDate(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === iso ? iso : undefined;
}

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

export function monthTitle(month: string, locale: Locale = "ru") {
  return months[locale].format(utcDate(month));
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

export function formatTime(value: string | null | undefined, locale: Locale = "ru", withSeconds = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return value;
  const { year, month, day, hour, minute, second } = Object.fromEntries(timestamp.formatToParts(date).map(({ type, value: part }) => [type, part]));
  const iso = `${year.padStart(4, "0")}-${month}-${day}`;
  return `${displayDate(iso, locale)} ${hour}:${minute}${withSeconds ? ":" + second : ""}`;
}
