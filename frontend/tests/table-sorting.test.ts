import assert from "node:assert/strict";
import { test } from "node:test";
import { sortTableRows } from "../src/ui/table-sorting.ts";

test("sorts incoming numbers stably with unavailable values last in both directions", () => {
  const rows = [
    { id: "first", value: 10 },
    { id: "missing", value: null },
    { id: "second", value: 10 },
    { id: "small", value: 2 },
    { id: "invalid", value: NaN },
  ];
  const value = (row: typeof rows[number]) => row.value;
  const ids = (ordered: typeof rows) => ordered.map(({ id }) => id);
  assert.deepEqual(ids(sortTableRows(rows, value, "descending", "ru")), ["first", "second", "small", "missing", "invalid"]);
  assert.deepEqual(ids(sortTableRows(rows, value, "ascending", "en")), ["small", "first", "second", "missing", "invalid"]);
  assert.deepEqual(ids(rows), ["first", "missing", "second", "small", "invalid"]);
});

test("uses natural ordering for names and chronological ordering for timestamp values", () => {
  const names = ["call-10.csv", "call-2.csv"];
  assert.deepEqual(sortTableRows(names, (name) => name, "ascending", "en"), ["call-2.csv", "call-10.csv"]);
  const dates = ["2026-11-28T01:00:00+03:00", "2026-11-27T23:00:00Z"];
  assert.deepEqual(sortTableRows(dates, Date.parse, "ascending", "ru"), dates);
});
