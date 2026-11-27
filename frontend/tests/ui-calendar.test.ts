import { strict as assert } from "node:assert";
import { test } from "node:test";
import { calendarMonth, defaultDateRange, monthStart, moveMonth } from "../src/ui/calendar.ts";

test("the report window includes today in Minsk and excludes the next day", () => {
  assert.deepEqual(defaultDateRange(new Date("2026-11-25T21:30:00Z")), {
    from: "2026-11-20",
    to: "2026-11-27",
  });
});

test("date arithmetic rolls over between years", () => {
  assert.deepEqual(defaultDateRange(new Date("2026-12-31T21:10:00Z")), {
    from: "2026-12-26",
    to: "2027-01-02",
  });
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
