import { strict as assert } from "node:assert";
import { test } from "node:test";
import { defaultDateRange } from "../src/ui/calendar.ts";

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
