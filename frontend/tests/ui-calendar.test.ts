import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  apiDateRange, calendarMonth, defaultReportDateRange, displayDate, formatTime, MAX_REPORT_END,
  minskDayStart, monthStart, moveMonth, parseDateInput,
} from "../src/ui/calendar.ts";

test("the end of the default report window is today in Minsk", () => {
  const range = defaultReportDateRange(new Date("2026-11-25T21:30:00Z"));
  assert.deepEqual(range, { from: "2026-11-20", to: "2026-11-26" });
  assert.deepEqual(apiDateRange(range), {
    from: "2026-11-20",
    to: "2026-11-27",
  });
});

test("the report window crosses years in the Minsk time zone", () => {
  const range = defaultReportDateRange(new Date("2026-12-31T21:10:00Z"));
  assert.deepEqual(range, { from: "2026-12-26", to: "2027-01-01" });
  assert.deepEqual(apiDateRange(range), {
    from: "2026-12-26",
    to: "2027-01-02",
  });
});

test("a single report day ends at midnight of the following day in the API", () => {
  for (const [day, next] of [
    ["2024-02-29", "2024-03-01"],
    ["2026-12-31", "2027-01-01"],
    [MAX_REPORT_END, "9999-12-31"],
  ]) {
    assert.deepEqual(apiDateRange({ from: day, to: day }), { from: day, to: next });
  }
});

test("Airflow period boundaries use Minsk midnight and historical offsets", () => {
  assert.equal(minskDayStart("2026-11-27"), "2026-11-26T21:00:00.000Z");
  assert.equal(minskDayStart("2010-01-01"), "2009-12-31T22:00:00.000Z");
});

test("the calendar uses Monday-first weeks and exact exclusive month boundaries", () => {
  const february = calendarMonth(monthStart("2024-02-29"));
  assert.equal(february.leading, 3);
  assert.equal(february.dates.length, 29);
  assert.equal(february.dates.at(-1), "2024-02-29");
  assert.equal(february.to, "2024-03-01");
  assert.equal(moveMonth("2026-12-01", 1), "2027-01-01");
  assert.equal(moveMonth("0001-01-01", -1), null);
  assert.equal(moveMonth("9999-12-01", 1), null);
});

test("date fields and timestamps use exact display formats without changing API dates", () => {
  assert.equal(displayDate("2026-11-27", "ru"), "27-11-2026");
  assert.equal(displayDate("2026-11-27", "en"), "2026-11-27");
  assert.equal(formatTime("2026-11-26T21:04:19Z", "ru"), "27-11-2026 00:04");
  assert.equal(formatTime("2026-11-26T21:04:19Z", "en", true), "2026-11-27 00:04:19");
  assert.equal(parseDateInput("29-02-2024"), "2024-02-29");
  for (const invalid of ["29-02-2026", "2026-02-31", "0000-01-01", "27-11-26"]) {
    assert.equal(parseDateInput(invalid), undefined);
  }
  assert.equal(parseDateInput("2026-11-27"), "2026-11-27");
});
