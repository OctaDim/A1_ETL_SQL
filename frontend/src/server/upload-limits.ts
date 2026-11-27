import { readFileSync } from "node:fs";
import defaults from "../../../config/partner-etl.json" with { type: "json" };
import { HttpError, record } from "./http.ts";

const indefiniteRetention = new Set(["mart_retention_days", "correction_history_retention_days"]);

export function loadUploadLimits() {
  try {
    const filename = process.env.A1_ETL_LIMITS_FILE;
    const overrides: unknown = filename ? JSON.parse(readFileSync(filename, "utf8")) : {};
    if (!record(overrides) || Object.keys(overrides).some((key) => !Object.hasOwn(defaults, key))) {
      throw new Error();
    }
    const limits = { ...defaults, ...overrides };
    if (process.env.A1_MAX_UPLOAD_BYTES !== undefined) {
      limits.upload_max_bytes = Number(process.env.A1_MAX_UPLOAD_BYTES);
    }
    if (Object.entries(limits).some(([key, value]) => !(value === null && indefiniteRetention.has(key)) &&
        (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) ||
        limits.upload_max_bytes > limits.spool_max_bytes || limits.upload_timeout_seconds > 2_147_483) {
      throw new Error();
    }
    return limits;
  } catch {
    throw new HttpError(503, "Проверьте серверную настройку лимитов загрузки.");
  }
}
