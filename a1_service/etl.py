"""Validate files concurrently and apply each attempt atomically to Oracle."""

import argparse
import asyncio
import hashlib
import json
import logging
from dataclasses import astuple
from datetime import UTC, date, timedelta
from itertools import batched
from time import perf_counter_ns
from uuid import uuid4

import oracledb

from a1_service.calls import MINSK, validate_calls
from a1_service.db import acquire, connection_pool, elapsed_ms, execute, query
from a1_service.registry import register
from a1_service.spool import upload_limit, uploads, utc_now
from oracle.init import sql

logger = logging.getLogger("a1.etl")
DUPLICATE = """
    SELECT source.file_id
    FROM etl_test.partner_etl_files source
    JOIN etl_test.partner_etl_files incoming ON incoming.file_id = :file_id
    WHERE source.partner_id = incoming.partner_id AND source.checksum = incoming.checksum
      AND source.upload_complete = 1 AND incoming.upload_complete = 1
      AND (source.received_at < incoming.received_at OR
           (source.received_at = incoming.received_at AND source.file_id < incoming.file_id))
    ORDER BY source.received_at, source.file_id
    FETCH FIRST 1 ROW ONLY
"""
LOCK_PARTNER = """
    SELECT partner_id FROM etl_test.partner_etl_partners
    WHERE partner_id = :partner_id FOR UPDATE WAIT 25
"""
FILE_STATE = "SELECT state FROM etl_test.partner_etl_files WHERE file_id = :file_id"
RUN_ATTEMPT = """
    SELECT id FROM etl_test.partner_etl_attempts WHERE file_id = :file_id AND run_id = :run_id
"""
NEW_ATTEMPT = """
    INSERT INTO etl_test.partner_etl_attempts (
        file_id, run_id, mode_name, state, rows_read, accepted, rejected, file_error, duplicate_of
    ) VALUES (
        :file_id, :run_id, :mode_name, :state, :rows_read, :accepted, :rejected, :file_error, :duplicate_of
    ) RETURNING id INTO :attempt
"""
ACCEPT_ROW = """
    INSERT INTO etl_test.partner_etl_accepted (
        attempt_id, line_number, call_id, subscriber_id, start_time, duration_sec, cost, status
    ) VALUES (:1, :2, :3, :4, :5, :6, :7, :8)
"""
REJECT_ROW = """
    INSERT INTO etl_test.partner_etl_rejections (attempt_id, line_number, call_id, reason)
    VALUES (:1, :2, :3, :4)
"""
FINISH_ATTEMPT = """
    UPDATE etl_test.partner_etl_attempts
    SET changed = :changed, updated = SYS_EXTRACT_UTC(SYSTIMESTAMP)
    WHERE id = :attempt
"""
FINISH_FILE = """
    UPDATE etl_test.partner_etl_files
    SET state = :state, latest_attempt = :attempt, updated = SYS_EXTRACT_UTC(SYSTIMESTAMP)
    WHERE file_id = :file_id
"""


def event(level, name, **fields):
    logger.log(level, "%s", json.dumps({"event": name, **fields}, separators=(",", ":")))


class ChecksumMismatch(ValueError):
    pass


def validate(path, metadata):
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != metadata["checksum"]:
            raise ChecksumMismatch
        stream.seek(0)
        return validate_calls(stream, partner=True, upload_complete=bool(metadata["upload_complete"]))


def prepare(pool, entry, mode, run_id):
    """Skip fully applied attempts and use the registered checksum before opening a file."""
    metadata, path = entry
    file_id = metadata["file_id"]
    with acquire(pool) as connection, connection.cursor() as cursor:
        if query(cursor, RUN_ATTEMPT, file_id=file_id, run_id=run_id):
            return None
        if mode == "resume" and query(cursor, FILE_STATE, file_id=file_id)[0]["state"] != "pending":
            return None
        matches = query(cursor, DUPLICATE, file_id=file_id)
    if mode == "resume" and matches:
        return metadata, path, None
    return metadata, path, validate(path, metadata)


def write_attempt(cursor, metadata, validated, duplicate, mode, run_id):
    file_id = metadata["file_id"]
    if validated is None:
        quality = {"rows": 0, "accepted": 0, "rejected": 0, "reasons": {}, "file_error": None}
    else:
        quality = validated.quality()
    if duplicate:
        state = "duplicate"
    elif not metadata["upload_complete"] or quality["file_error"] == "truncated_row":
        state = "partial"
    elif quality["file_error"]:
        state = "invalid"
    else:
        state = "processed"

    output = cursor.var(int)
    execute(cursor, NEW_ATTEMPT, file_id=file_id, run_id=run_id, mode_name=mode, state=state,
            rows_read=quality["rows"], accepted=quality["accepted"], rejected=quality["rejected"],
            file_error=quality["file_error"], duplicate_of=duplicate, attempt=output)
    attempt = output.getvalue()[0]

    if validated:
        with cursor.connection.cursor() as bulk:
            if validated.records:
                bulk.setinputsizes(None, None, 512, 512, oracledb.DB_TYPE_TIMESTAMP, None, None, 9)
                accepted = ((attempt, line, *astuple(call)) for line, call in validated.records)
                for batch in batched(accepted, 1000):
                    bulk.executemany(ACCEPT_ROW, list(batch))
            if validated.rejections:
                bulk.setinputsizes(None, None, 512, 48)
                rejected = ((attempt, item.line, item.call_id, item.reason) for item in validated.rejections)
                for batch in batched(rejected, 1000):
                    bulk.executemany(REJECT_ROW, list(batch))

    changed = 0
    if quality["accepted"] and (not duplicate or mode == "revalidate"):
        binds = {"attempt": attempt, "file_id": duplicate or file_id}
        changed = query(cursor, sql("etl", "count_new"), **binds)[0]["total"]
        execute(cursor, sql("etl", "insert_history"), **binds)
        changed += cursor.rowcount
        execute(cursor, sql("etl", "merge_calls"), **binds)
    execute(cursor, FINISH_ATTEMPT, changed=changed, attempt=attempt)
    execute(cursor, FINISH_FILE, state=state, attempt=attempt, file_id=file_id)
    return {"status": state, "changed": int(changed), **quality}


def apply(pool, prepared, mode, run_id):
    metadata, path, validated = prepared
    file_id = metadata["file_id"]
    started = perf_counter_ns()
    with acquire(pool) as connection, connection.cursor() as cursor:
        query(cursor, LOCK_PARTNER, partner_id=metadata["partner_id"])
        if query(cursor, RUN_ATTEMPT, file_id=file_id, run_id=run_id):
            return False
        if mode == "resume" and query(cursor, FILE_STATE, file_id=file_id)[0]["state"] != "pending":
            return False
        matches = query(cursor, DUPLICATE, file_id=file_id)
        duplicate = matches[0]["file_id"] if matches else None
        if duplicate and mode == "resume":
            validated = None
        if validated is None and not duplicate:
            validated = validate(path, metadata)
        outcome = write_attempt(cursor, metadata, validated, duplicate, mode, run_id)
        connection.commit()
    level = logging.WARNING if (outcome["rejected"] or not metadata["upload_complete"]
                                or outcome["file_error"]) else logging.INFO
    event(level, "file_processed", run_id=run_id, file_id=file_id,
          duration_ms=elapsed_ms(started), upload_interrupted=not bool(metadata["upload_complete"]), **outcome)
    return True


def calendar_day(instant):
    return instant.replace(tzinfo=UTC).astimezone(MINSK).date()


def error_type(error):
    if isinstance(error, ChecksumMismatch):
        return "spool_checksum_mismatch"
    if isinstance(error, oracledb.Error):
        return getattr(error.args[0], "full_code", "oracle_error")
    return "file_io" if isinstance(error, OSError) else "etl_error"


def validation_batches(candidates, jobs):
    budget = upload_limit()
    batch = []
    size = 0
    for entry in candidates:
        byte_count = entry[0]["byte_count"]
        if batch and (len(batch) == jobs or size + byte_count > budget):
            yield batch
            batch = []
            size = 0
        batch.append(entry)
        size += byte_count
    if batch:
        yield batch


async def run(mode="resume", receipt_date=None, run_id=None, *, jobs=4):
    if mode not in ("resume", "revalidate") or (mode == "revalidate" and receipt_date is None):
        raise ValueError("Revalidation requires a receipt date")
    if receipt_date is not None and not isinstance(receipt_date, date):
        receipt_date = date.fromisoformat(receipt_date)
    identifier = hashlib.sha256(run_id.encode()).hexdigest()[:32] if run_id else uuid4().hex
    started = perf_counter_ns()
    event(logging.INFO, "run_started", run_id=identifier)
    pool = await asyncio.to_thread(connection_pool, "worker")
    processed = failed = 0
    try:
        candidates = []
        for batch in batched(await asyncio.to_thread(uploads), jobs):
            registered = await asyncio.gather(*(
                asyncio.to_thread(register, pool, entry[0]) for entry in batch
            ), return_exceptions=True)
            for entry, registration in zip(batch, registered, strict=True):
                metadata, _ = entry
                if isinstance(registration, Exception):
                    failed += 1
                    event(logging.ERROR, "file_registration_failed", run_id=identifier,
                          file_id=metadata["file_id"], error_code=error_type(registration))
                elif receipt_date is None or calendar_day(metadata["received_at"]) == receipt_date:
                    candidates.append(entry)
        if failed:
            raise RuntimeError(f"ETL could not register {failed} file(s)")
        for batch in validation_batches(candidates, jobs):
            ready = await asyncio.gather(*(
                asyncio.to_thread(prepare, pool, entry, mode, identifier) for entry in batch
            ), return_exceptions=True)
            for (metadata, _), prepared in zip(batch, ready, strict=True):
                try:
                    if isinstance(prepared, Exception):
                        raise prepared
                    if prepared is not None:
                        processed += await asyncio.to_thread(apply, pool, prepared, mode, identifier)
                except Exception as error:
                    failed += 1
                    event(logging.ERROR, "file_processing_failed", run_id=identifier,
                          file_id=metadata["file_id"], error_code=error_type(error))
        with acquire(pool) as connection, connection.cursor() as cursor:
            oldest = query(cursor, """
                SELECT MIN(received_at) AS oldest FROM etl_test.partner_etl_files WHERE state = 'pending'
            """)[0]["oldest"]
        oldest_ms = max(0, int((utc_now() - oldest) / timedelta(milliseconds=1))) if oldest else 0
        event(logging.ERROR if failed else logging.INFO, "run_finished", run_id=identifier,
              status="failed" if failed else "success", processed=processed, failed=failed,
              oldest_pending_age_ms=oldest_ms, duration_ms=elapsed_ms(started))
        if failed:
            raise RuntimeError(f"ETL failed for {failed} file(s)")
        return processed
    finally:
        await asyncio.to_thread(pool.close)


def main():
    parser = argparse.ArgumentParser(description="Process partner call files in Oracle")
    parser.add_argument("--mode", choices=("resume", "revalidate"), default="resume")
    parser.add_argument("--date", type=date.fromisoformat, help="Receipt date in Europe/Minsk")
    parser.add_argument("--run-id", help="Stable identifier used by the scheduler for task retries")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    try:
        asyncio.run(run(args.mode, args.date, args.run_id))
    except Exception as error:
        event(logging.ERROR, "run_failed", error_code=error_type(error))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
