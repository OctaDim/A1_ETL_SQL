"""Read partner-scoped file reports and the charge mart with bound parameters."""

import json
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request

from a1_service.api.auth import partner_for
from a1_service.calls import MINSK
from a1_service.db import select
from a1_service.api.responses import envelope

router = APIRouter(prefix="/api/v1/partner", tags=["Partner ETL"])
FileID = Annotated[str, Path(pattern=r"^[0-9a-f]{32}$")]
Limit = Annotated[int, Query(ge=1, le=500)]
Offset = Annotated[int, Query(ge=0)]
Subscriber = Annotated[str | None, Query(max_length=128)]

PAGINATION = " OFFSET :offset ROWS FETCH NEXT :row_limit ROWS ONLY"
FILES_SOURCE = " FROM etl_test.partner_etl_files f"
FILES_SCOPE = " WHERE f.partner_id = :partner_id"
HISTORY_FOR_ATTEMPT = """
    h.source_file = COALESCE(a.duplicate_of, a.file_id)
    AND h.created BETWEEN a.created AND a.updated
"""
CORRECTED_COUNT = """
    CASE WHEN a.changed > 0 THEN (
        SELECT COUNT(*)
        FROM etl_test.partner_call_history h
        JOIN etl_test.partner_calls c ON c.id = h.call_row_id
        WHERE c.partner_id = f.partner_id AND
""" + HISTORY_FOR_ATTEMPT + """
    ) ELSE 0 END AS corrected
"""
FILES = """
    SELECT f.file_id, f.filename, f.received_at, f.checksum, f.byte_count, f.upload_complete,
           f.state, f.latest_attempt, f.created, f.updated, a.rows_read, a.accepted,
           COALESCE(a.rejected, 0) AS rejected,
""" + CORRECTED_COUNT + FILES_SOURCE + """
    LEFT JOIN etl_test.partner_etl_attempts a ON a.id = f.latest_attempt AND a.file_id = f.file_id
""" + FILES_SCOPE
RECEIVED_IN_PERIOD = """
    AND f.received_at >= :date_from AND f.received_at < :date_to
"""
FILES_PERIOD = FILES + RECEIVED_IN_PERIOD
FILE_ORDERS = {
    "oldest": " ORDER BY f.received_at, f.file_id",
    "newest": " ORDER BY f.received_at DESC, f.file_id DESC",
}
ATTEMPT_SOURCE = """
    FROM etl_test.partner_etl_attempts a
    JOIN etl_test.partner_etl_files f ON f.file_id = a.file_id
    WHERE f.partner_id = :partner_id
"""
ATTEMPT_COLUMNS = """
    SELECT a.id AS attempt_id, a.file_id, a.mode_name, a.state, a.rows_read, a.accepted, a.rejected,
           a.changed, a.file_error, a.duplicate_of, a.created, a.updated
"""
ATTEMPTS = ATTEMPT_COLUMNS + ATTEMPT_SOURCE
ATTEMPTS_WITH_CORRECTIONS = ATTEMPT_COLUMNS + ", " + CORRECTED_COUNT + ATTEMPT_SOURCE
LATEST_IN_PERIOD = RECEIVED_IN_PERIOD + " AND f.latest_attempt = a.id"
ATTEMPTS_PERIOD = ATTEMPTS_WITH_CORRECTIONS + LATEST_IN_PERIOD + """
    ORDER BY f.received_at, f.file_id
""" + PAGINATION
REASONS = """
    SELECT r.reason, COUNT(*) AS total
    FROM etl_test.partner_etl_rejections r
    WHERE r.attempt_id = :attempt
    GROUP BY r.reason ORDER BY r.reason
"""
SUMMARY = """
    SELECT r.subscriber_id, COUNT(*) AS successful_calls,
           SUM(r.duration_sec) AS duration_sec, SUM(r.cost) AS cost
    FROM etl_test.partner_etl_accepted r
    WHERE r.attempt_id = :attempt AND r.status = :status
    GROUP BY r.subscriber_id
    ORDER BY r.subscriber_id
""" + PAGINATION
REJECTIONS = """
    SELECT r.line_number, r.call_id, r.reason
    FROM etl_test.partner_etl_rejections r
    WHERE r.attempt_id = :attempt
    ORDER BY r.line_number, r.reason
""" + PAGINATION
FILE_RECORDS = """
    SELECT r.line_number, r.call_id, r.subscriber_id, r.start_time, r.duration_sec, r.cost, r.status
    FROM etl_test.partner_etl_accepted r
    WHERE r.attempt_id = :attempt AND r.status = :status
    ORDER BY r.line_number
""" + PAGINATION
FILE_CHANGE_SOURCE = """
    FROM etl_test.partner_etl_attempts a
    JOIN etl_test.partner_etl_files f ON f.file_id = a.file_id
    JOIN etl_test.partner_etl_accepted r ON r.attempt_id = a.id
    JOIN etl_test.partner_calls c ON c.partner_id = f.partner_id AND c.call_id = r.call_id
    LEFT JOIN etl_test.partner_call_history h ON h.call_row_id = c.id AND
""" + HISTORY_FOR_ATTEMPT + """
    WHERE a.id = :attempt AND f.partner_id = :partner_id
      AND (h.id IS NOT NULL OR c.created BETWEEN a.created AND a.updated)
"""
FILE_CHANGE_COUNTS = """
    SELECT COUNT(CASE WHEN h.id IS NULL THEN 1 END) AS added, COUNT(h.id) AS corrected
""" + FILE_CHANGE_SOURCE
FILE_CHANGES = """
    SELECT r.line_number, r.call_id, r.subscriber_id, r.start_time, r.duration_sec, r.cost, r.status,
           COALESCE(a.duplicate_of, a.file_id) AS source_file, COALESCE(h.edited, c.created) AS changed_at,
           h.previous_values, h.new_values
""" + FILE_CHANGE_SOURCE + """
      AND (:kind IS NULL OR CASE WHEN h.id IS NULL THEN 'created' ELSE 'corrected' END = :kind)
    ORDER BY r.line_number, h.id
""" + PAGINATION
ACCEPTED_PERIOD = """
    SELECT f.file_id, r.line_number, r.call_id, r.subscriber_id, r.start_time, r.duration_sec, r.cost
    FROM etl_test.partner_etl_accepted r
    JOIN etl_test.partner_etl_files f ON f.latest_attempt = r.attempt_id
    WHERE f.partner_id = :partner_id AND r.status = :status AND f.state <> 'duplicate'
      AND r.start_time >= :date_from AND r.start_time < :date_to
      AND (:subscriber_id IS NULL OR r.subscriber_id = :subscriber_id)
"""
MART = """
    SELECT c.id, c.call_id, c.subscriber_id, c.start_time, c.duration_sec, c.cost, c.status,
           c.source_file, c.created, c.updated
    FROM etl_test.partner_calls c
    WHERE c.partner_id = :partner_id AND c.status = :status
      AND c.start_time >= :date_from AND c.start_time < :date_to
      AND (:subscriber_id IS NULL OR c.subscriber_id = :subscriber_id)
"""
HISTORY = """
    SELECT h.id, c.id AS call_row_id, c.call_id, h.source_file, h.start_time, h.previous_values,
           h.new_values, h.created, h.edited, h.updated, c.created AS call_created
    FROM etl_test.partner_call_history h
    JOIN etl_test.partner_calls c ON c.id = h.call_row_id
    WHERE c.partner_id = :partner_id
      AND h.edited >= :date_from AND h.edited < :date_to
      AND (:call_id IS NULL OR c.call_id = :call_id)
"""

AVAILABILITY = {
    "files": ("received_at", "SELECT f.received_at" + FILES_SOURCE + FILES_SCOPE + RECEIVED_IN_PERIOD, ()),
    "attempts": ("received_at", "SELECT f.received_at " + ATTEMPT_SOURCE + LATEST_IN_PERIOD
                 + " AND (:file_id IS NULL OR f.file_id = :file_id)", ("file_id",)),
    "calls": ("start_time", ACCEPTED_PERIOD, ("subscriber_id", "status")),
    "mart": ("start_time", MART, ("subscriber_id", "status")),
    "history": ("edited", HISTORY, ("call_id",)),
}


def period(
    date_from: Annotated[date, Query(alias="from")],
    date_to: Annotated[date, Query(alias="to")],
):
    if date_to <= date_from:
        raise HTTPException(422, "End of period must be after its start")

    def utc_midnight(day):
        return datetime(day.year, day.month, day.day, tzinfo=MINSK).astimezone(UTC).replace(tzinfo=None)

    try:
        return {"date_from": utc_midnight(date_from), "date_to": utc_midnight(date_to)}
    except OverflowError:
        raise HTTPException(422, "Period is outside the supported date range") from None


Window = Annotated[dict, Depends(period)]


class Reader:
    def __init__(self, request: Request):
        self.partner = partner_for(request, "read")
        self.pool = request.app.state.pool
        self.elapsed = 0.0

    def query(self, statement, **binds):
        result, duration = select(self.pool, statement, **binds)
        self.elapsed += duration
        return result

    def scoped(self, statement, **binds):
        return self.query(statement, partner_id=self.partner, **binds)


PartnerRead = Annotated[Reader, Depends(Reader)]


@router.get("/available-days")
def available_days(
    reader: PartnerRead, window: Window, report: Literal["files", "attempts", "calls", "mart", "history"],
    subscriber_id: Subscriber = None,
    call_id: Annotated[str | None, Query(max_length=128)] = None,
    file_id: Annotated[str | None, Query(pattern=r"^[0-9a-f]{32}$")] = None,
):
    """Return the Minsk dates with at least one matching row in a calendar month."""
    if window["date_to"] - window["date_from"] > timedelta(days=32):
        raise HTTPException(422, "Availability period exceeds one month")
    column, matching_rows, filters = AVAILABILITY[report]
    values = {"subscriber_id": subscriber_id, "call_id": call_id, "file_id": file_id, "status": "completed"}
    rows = reader.scoped(f"""
        SELECT DISTINCT TO_CHAR(
            FROM_TZ(CAST(report_rows.{column} AS TIMESTAMP), 'UTC') AT TIME ZONE 'Europe/Minsk',
            'YYYY-MM-DD'
        ) AS data_day
        FROM ({matching_rows}) report_rows
        ORDER BY data_day
    """, **window, **{key: values[key] for key in filters})
    return response([row["data_day"] for row in rows], reader.elapsed)


@router.get("/files")
def list_files(
    reader: PartnerRead, window: Window, limit: Limit = 100, offset: Offset = 0,
    order: Literal["oldest", "newest"] = "oldest",
):
    return response(reader.scoped(FILES_PERIOD + FILE_ORDERS[order] + PAGINATION,
                                  **window, row_limit=limit, offset=offset), reader.elapsed)


@router.get("/files/{file_id}")
def file_detail(
    file_id: FileID, reader: PartnerRead, limit: Limit = 100, offset: Offset = 0,
):
    files = reader.scoped(FILES + " AND f.file_id = :file_id", file_id=file_id)
    if not files:
        raise HTTPException(404, "File not found")
    attempts = reader.scoped(ATTEMPTS_WITH_CORRECTIONS + " AND f.file_id = :file_id ORDER BY a.id DESC" + PAGINATION,
                             file_id=file_id, row_limit=limit, offset=offset)
    return response({**files[0], "attempts": attempts}, reader.elapsed)


@router.get("/file-reports")
def list_file_reports(
    reader: PartnerRead,
    window: Window,
    file_id: Annotated[str | None, Query(pattern=r"^[0-9a-f]{32}$")] = None,
    limit: Limit = 100,
    offset: Offset = 0,
    summary_offset: Offset = 0,
    rejection_offset: Offset = 0,
):
    if file_id is None:
        rows = reader.scoped(ATTEMPTS_PERIOD, **window, row_limit=limit, offset=offset)
        return response(rows, reader.elapsed)
    attempts = reader.scoped(ATTEMPTS + LATEST_IN_PERIOD + " AND f.file_id = :file_id", file_id=file_id, **window)
    if not attempts:
        raise HTTPException(404, "File processing report not found in the selected period")
    return detailed_report(reader, attempts[0], limit, summary_offset, rejection_offset)


def find_attempt(reader, file_id, attempt_id):
    attempts = reader.scoped(ATTEMPTS + """
        AND f.file_id = :file_id
        AND ((:attempt_id IS NULL AND a.id = f.latest_attempt) OR a.id = :attempt_id)
    """, file_id=file_id, attempt_id=attempt_id)
    if not attempts:
        raise HTTPException(404, "File processing report not found")
    return attempts[0]


@router.get("/files/{file_id}/report")
def file_report(
    file_id: FileID,
    reader: PartnerRead,
    attempt_id: Annotated[int | None, Query(ge=1)] = None,
    limit: Limit = 100,
    summary_offset: Offset = 0,
    rejection_offset: Offset = 0,
):
    attempt = find_attempt(reader, file_id, attempt_id)
    return detailed_report(reader, attempt, limit, summary_offset, rejection_offset)


def detailed_report(reader, attempt, limit, summary_offset, rejection_offset):
    binds = {"attempt": attempt["attempt_id"]}
    reasons = reader.query(REASONS, **binds)
    summary = reader.query(SUMMARY, **binds, status="completed", row_limit=limit, offset=summary_offset)
    rejections = reader.query(REJECTIONS, **binds, row_limit=limit, offset=rejection_offset)
    counts = reader.scoped(FILE_CHANGE_COUNTS, **binds)[0] if attempt["changed"] else {"added": 0, "corrected": 0}
    return response({
        **attempt, **counts, "subscriber_summary": summary, "rejections": rejections,
        "reasons": {reason["reason"]: reason["total"] for reason in reasons},
    }, reader.elapsed)


@router.get("/files/{file_id}/records")
def file_records(
    file_id: FileID, reader: PartnerRead, attempt_id: Annotated[int | None, Query(ge=1)] = None,
    limit: Limit = 100, offset: Offset = 0,
):
    attempt = find_attempt(reader, file_id, attempt_id)
    rows = reader.query(FILE_RECORDS, attempt=attempt["attempt_id"], status="completed",
                        row_limit=limit, offset=offset)
    return response(rows, reader.elapsed)


@router.get("/files/{file_id}/history")
def file_history(
    file_id: FileID, reader: PartnerRead, attempt_id: Annotated[int | None, Query(ge=1)] = None,
    kind: Literal["created", "corrected"] | None = None, limit: Limit = 100, offset: Offset = 0,
):
    attempt = find_attempt(reader, file_id, attempt_id)
    rows = reader.scoped(FILE_CHANGES, attempt=attempt["attempt_id"], kind=kind, row_limit=limit, offset=offset)
    snapshot_fields = ("subscriber_id", "start_time", "duration_sec", "cost", "status", "source_file")
    changes = []
    for row in rows:
        corrected = row["previous_values"] is not None
        changes.append({
            "line_number": row["line_number"], "call_id": row["call_id"], "changed_at": row["changed_at"],
            "kind": "corrected" if corrected else "created",
            "previous_values": json.loads(row["previous_values"]) if corrected else None,
            "new_values": json.loads(row["new_values"]) if corrected else {key: row[key] for key in snapshot_fields},
        })
    return response(changes, reader.elapsed)


@router.get("/calls")
def successful_calls(
    reader: PartnerRead, window: Window, subscriber_id: Subscriber = None,
    limit: Limit = 100, offset: Offset = 0,
):
    rows = reader.scoped(ACCEPTED_PERIOD + " ORDER BY start_time, file_id, line_number" + PAGINATION,
                         **window, subscriber_id=subscriber_id,
                         status="completed", row_limit=limit, offset=offset)
    return response(rows, reader.elapsed)


@router.get("/mart")
def mart(
    reader: PartnerRead, window: Window, subscriber_id: Subscriber = None,
    limit: Limit = 100, offset: Offset = 0,
):
    rows = reader.scoped(MART + " ORDER BY start_time, id" + PAGINATION, **window, subscriber_id=subscriber_id,
                         status="completed", row_limit=limit, offset=offset)
    return response(rows, reader.elapsed)


@router.get("/history", description="Correction dates define the period. Call start time is returned separately.")
def history(
    reader: PartnerRead, window: Window, call_id: Annotated[str | None, Query(max_length=128)] = None,
    limit: Limit = 100, offset: Offset = 0,
):
    rows = reader.scoped(HISTORY + " ORDER BY edited, id" + PAGINATION,
                         **window, call_id=call_id, row_limit=limit, offset=offset)
    for row in rows:
        for column in ("previous_values", "new_values"):
            row[column] = json.loads(row[column])
    return response(rows, reader.elapsed)


def response(data, elapsed):
    return envelope(data, elapsed, utc=True)
