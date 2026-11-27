"""Validate files concurrently and apply each attempt atomically to Oracle."""

import argparse
import asyncio
import hashlib
import logging
import resource
from datetime import UTC, date, timedelta
from itertools import batched
from threading import Event
from time import perf_counter_ns
from uuid import uuid4

from a1_service.calls import MINSK
from a1_service.db import acquire, connection_pool, elapsed_ms, execute, query
from a1_service.diagnostics import error_type, event
from a1_service.etl.staging import stage_file
from a1_service.limits import load_limits
from a1_service.partner.registry import register
from a1_service.partner.spool import ensure_spool_root, processing_lock, uploads, utc_now
from oracle.sql_files import sql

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
        :file_id, :run_id, :mode_name, :state, 0, 0, 0, :file_error, :duplicate_of
    ) RETURNING id INTO :attempt
"""
COPY_REJECTIONS = """
    INSERT INTO etl_test.partner_etl_rejections (attempt_id, line_number, call_id, reason)
    SELECT :attempt, line_number, call_id, reason FROM etl_test.partner_etl_stage_rejected
"""
ACCEPTED_COUNT = """
    SELECT COUNT(*) AS total FROM etl_test.partner_etl_accepted WHERE attempt_id = :attempt
"""
REJECTION_COUNTS = """
    SELECT reason, COUNT(*) AS occurrences, COUNT(DISTINCT line_number) AS line_count
    FROM etl_test.partner_etl_stage_rejected
    GROUP BY GROUPING SETS ((reason), ())
"""
FINISH_ATTEMPT = """
    UPDATE etl_test.partner_etl_attempts
    SET rows_read = :rows_read, accepted = :accepted, rejected = :rejected,
        changed = :changed, updated = SYS_EXTRACT_UTC(SYSTIMESTAMP)
    WHERE id = :attempt
"""
FINISH_FILE = """
    UPDATE etl_test.partner_etl_files
    SET state = :state, latest_attempt = :attempt, updated = SYS_EXTRACT_UTC(SYSTIMESTAMP)
    WHERE file_id = :file_id
"""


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
    return metadata, path, bool(matches and mode == "resume")


def write_attempt(cursor, metadata, file_error, duplicate, mode, run_id):
    file_id = metadata["file_id"]
    if duplicate:
        state = "duplicate"
    elif not metadata["upload_complete"] or file_error == "truncated_row":
        state = "partial"
    elif file_error:
        state = "invalid"
    else:
        state = "processed"

    output = cursor.var(int)
    execute(cursor, NEW_ATTEMPT, file_id=file_id, run_id=run_id, mode_name=mode, state=state,
            file_error=file_error, duplicate_of=duplicate, attempt=output)
    attempt = output.getvalue()[0]

    accepted = rejected = 0
    reasons = {}
    if not duplicate or mode == "revalidate":
        execute(cursor, sql("etl", "classify_stage"), attempt=attempt)
        execute(cursor, COPY_REJECTIONS, attempt=attempt)
        accepted = int(query(cursor, ACCEPTED_COUNT, attempt=attempt)[0]["total"])
        for count in query(cursor, REJECTION_COUNTS):
            if count["reason"] is None:
                rejected = int(count["line_count"])
            else:
                reasons[count["reason"]] = int(count["occurrences"])

    changed = 0
    if accepted:
        binds = {"attempt": attempt, "file_id": duplicate or file_id}
        changed = query(cursor, sql("etl", "count_new"), **binds)[0]["total"]
        execute(cursor, sql("etl", "insert_history"), **binds)
        changed += cursor.rowcount
        execute(cursor, sql("etl", "merge_calls"), **binds)
    execute(cursor, FINISH_ATTEMPT, rows_read=accepted + rejected, accepted=accepted, rejected=rejected,
            changed=changed, attempt=attempt)
    execute(cursor, FINISH_FILE, state=state, attempt=attempt, file_id=file_id)
    return dict(status=state, changed=int(changed), rows=accepted + rejected, accepted=accepted,
                rejected=rejected, reasons=reasons, file_error=file_error)


def apply(pool, prepared, mode, run_id, *, limits=None, previous=None):
    metadata, path, skip_staging = prepared
    limits = limits or load_limits()
    file_id = metadata["file_id"]
    started = perf_counter_ns()
    with acquire(pool, timeout_ms=limits.etl_sql_timeout_seconds * 1000) as connection, connection.cursor() as cursor:
        file_error = None if skip_staging else stage_file(connection, path, metadata, limits)
        if previous is not None:
            previous.wait()
        query(cursor, LOCK_PARTNER, partner_id=metadata["partner_id"])
        if query(cursor, RUN_ATTEMPT, file_id=file_id, run_id=run_id):
            return False
        if mode == "resume" and query(cursor, FILE_STATE, file_id=file_id)[0]["state"] != "pending":
            return False
        matches = query(cursor, DUPLICATE, file_id=file_id)
        duplicate = matches[0]["file_id"] if matches else None
        if duplicate and mode == "resume":
            file_error = None
        elif skip_staging:
            file_error = stage_file(connection, path, metadata, limits)
        outcome = write_attempt(cursor, metadata, file_error, duplicate, mode, run_id)
        connection.commit()
    level = logging.WARNING if (outcome["rejected"] or not metadata["upload_complete"]
                                or outcome["file_error"]) else logging.INFO
    event(level, "file_processed", run_id=run_id, file_id=file_id,
          duration_ms=elapsed_ms(started), upload_interrupted=not bool(metadata["upload_complete"]), **outcome)
    return True


def calendar_day(instant):
    return instant.replace(tzinfo=UTC).astimezone(MINSK).date()


def process_file(pool, entry, mode, run_id, limits, previous, finished):
    try:
        prepared = prepare(pool, entry, mode, run_id)
        if prepared is not None:
            return apply(pool, prepared, mode, run_id, limits=limits, previous=previous)
        return False
    finally:
        if previous is not None:
            previous.wait()
        finished.set()


async def run(mode="resume", receipt_date=None, run_id=None, *, limits=None):
    if mode not in ("resume", "revalidate") or (mode == "revalidate" and receipt_date is None):
        raise ValueError("Revalidation requires a receipt date")
    if receipt_date is not None and not isinstance(receipt_date, date):
        receipt_date = date.fromisoformat(receipt_date)
    with processing_lock(ensure_spool_root()):
        return await process_uploads(mode, receipt_date, run_id, limits or load_limits())


async def process_uploads(mode, receipt_date, run_id, limits):
    identifier = hashlib.sha256(run_id.encode()).hexdigest()[:32] if run_id else uuid4().hex
    started = perf_counter_ns()
    event(logging.INFO, "run_started", run_id=identifier)
    jobs = limits.etl_parallelism
    pool = await asyncio.to_thread(connection_pool, "worker", maximum=jobs)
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
        for batch in batched(candidates, jobs):
            events = [None, *(Event() for _ in batch)]
            results = await asyncio.gather(*(
                asyncio.to_thread(process_file, pool, entry, mode, identifier, limits, events[i], events[i + 1])
                for i, entry in enumerate(batch)
            ), return_exceptions=True)
            for (metadata, _), result in zip(batch, results, strict=True):
                if isinstance(result, Exception):
                    failed += 1
                    event(logging.ERROR, "file_processing_failed", run_id=identifier,
                          file_id=metadata["file_id"], error_code=error_type(result))
                else:
                    processed += result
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
        limits = load_limits()
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        budget = limits.etl_memory_max_bytes
        if soft != resource.RLIM_INFINITY:
            budget = min(budget, soft)
        resource.setrlimit(resource.RLIMIT_AS, (budget, hard))
        asyncio.run(run(args.mode, args.date, args.run_id, limits=limits))
    except Exception as error:
        event(logging.ERROR, "run_failed", error_code=error_type(error))
        return 1
    return 0
