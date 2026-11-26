import { strict as assert } from "node:assert";
import { test } from "node:test";
import { logMessage, manualRunId } from "../src/server/airflow.ts";

test("a confirmed run is stable for retries and scoped to the initiating login", () => {
  const id = "117020d4-57bc-4b1c-967e-b2fe399ccdb7";
  const same = manualRunId("operator-one", id);
  assert.match(same, /^manual__bff_[0-9a-f]{32}$/);
  assert.equal(manualRunId("operator-one", id), same);
  assert.notEqual(manualRunId("operator-two", id), same);
  assert.throws(() => manualRunId("operator-one", "../another-run"), { status: 400 });
});

test("Airflow messages expose only selected event names and normalized Oracle codes", () => {
  const arbitrary = "fixture customer value";
  assert.equal(logMessage({ event: arbitrary, error_code: arbitrary }), null);
  assert.equal(logMessage({ event: "Task failed with exception", stack: arbitrary }), "Шаг Airflow завершился с ошибкой.");
  assert.equal(logMessage({ event: "file_processing_failed", error_code: "ORA-00942", subscriber_id: arbitrary }),
    "Ошибка обработки файла (ORA-00942)");
  assert.equal(logMessage(`{"event":"file_processed","subscriber_id":"${arbitrary}"}`), "Файл обработан");
});
