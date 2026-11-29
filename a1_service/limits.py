"""Shared upload and ETL limits with an optional installation override."""

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path


DEFAULTS_PATH = Path(__file__).resolve().parents[1] / "config" / "partner-etl.json"
OPTIONAL_RETENTION_DAYS = {"mart_retention_days", "correction_history_retention_days"}


@dataclass(frozen=True)
class Limits:
    upload_max_bytes: int
    upload_parallelism: int
    upload_large_parallelism: int
    upload_large_threshold_bytes: int
    upload_timeout_seconds: int
    multipart_upload_max_bytes: int
    summary_max_bytes: int
    summary_parallelism: int
    spool_max_bytes: int
    spool_min_free_bytes: int
    spool_retention_days: int
    spool_cleanup_free_percent: int
    spool_cleanup_time: str
    read_block_bytes: int
    csv_record_max_bytes: int
    batch_max_rows: int
    batch_max_bytes: int
    etl_parallelism: int
    etl_max_active_runs: int
    etl_sql_timeout_seconds: int
    etl_memory_max_bytes: int
    oracle_owner_data_quota_mib: int
    pilot_rows_per_file: int
    expected_files_per_day: int
    expected_rows_per_file: int
    attempt_summary_retention_days: int
    row_detail_retention_days: int
    mart_retention_days: int | None
    correction_history_retention_days: int | None


def load_limits():
    values = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    if filename := os.getenv("A1_ETL_LIMITS_FILE"):
        overrides = json.loads(Path(filename).read_text(encoding="utf-8"))
        if not isinstance(overrides, dict) or overrides.keys() - values.keys():
            raise ValueError("Unknown ETL limit")
        values.update(overrides)
    if "A1_MAX_UPLOAD_BYTES" in os.environ:
        values["upload_max_bytes"] = int(os.environ["A1_MAX_UPLOAD_BYTES"])
    cleanup_time = values["spool_cleanup_time"]
    if not isinstance(cleanup_time, str) or not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", cleanup_time):
        raise ValueError("The spool cleanup time must be HH:MM")
    if any(type(value) is not int or not 0 < value < 2**53 for key, value in values.items()
           if key != "spool_cleanup_time" and (value is not None or key not in OPTIONAL_RETENTION_DAYS)):
        raise ValueError("ETL limits must be positive safe integers")
    if values["upload_max_bytes"] > values["spool_max_bytes"]:
        raise ValueError("The upload limit exceeds the spool quota")
    if values["spool_cleanup_free_percent"] > 100:
        raise ValueError("The spool cleanup percentage cannot exceed 100")
    if values["upload_timeout_seconds"] > 2_147_483:
        raise ValueError("The upload timeout exceeds the HTTP timer range")
    if values["etl_sql_timeout_seconds"] > 4_294_967:
        raise ValueError("The ETL SQL timeout exceeds the driver timer range")
    if values["batch_max_bytes"] < values["csv_record_max_bytes"] + 128:
        raise ValueError("The batch byte limit cannot hold a maximum-sized CSV record")
    return Limits(**values)
