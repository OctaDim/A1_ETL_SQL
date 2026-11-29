"""HTTP API for the Oracle exercises and partner file ingestion."""

import asyncio
import logging
import os
import re
from contextlib import asynccontextmanager, nullcontext
from datetime import date, datetime, time, timedelta
from tempfile import SpooledTemporaryFile, TemporaryFile
from time import perf_counter_ns
from urllib.parse import unquote

import oracledb
from fastapi import FastAPI, HTTPException, Request
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse

from a1_service.api.auth import load_credentials, partner_for
from a1_service.calls import MINSK, validate_calls
from a1_service.api.partner_queries import router as partner_router
from a1_service.api.responses import envelope
from a1_service.db import acquire, connection_pool, elapsed_ms, execute, select
from a1_service.diagnostics import error_type, event
from a1_service.limits import load_limits
from a1_service.partner.registry import register
from a1_service.partner.spool import SpoolCapacityExceeded, Upload, ensure_spool_root
from oracle.sql_files import sql


@asynccontextmanager
async def lifespan(app):
    app.state.credentials = load_credentials()
    limits = app.state.limits = load_limits()
    app.state.summary_slots = asyncio.Semaphore(limits.summary_parallelism)
    app.state.upload_slots = asyncio.Semaphore(limits.upload_parallelism)
    app.state.large_upload_slots = asyncio.Semaphore(limits.upload_large_parallelism)
    pool = await run_in_threadpool(connection_pool)
    app.state.pool = pool
    try:
        yield
    finally:
        await run_in_threadpool(pool.close)


app = FastAPI(title="Oracle 19c and partner ETL", version="1.0", lifespan=lifespan)
app.include_router(partner_router)


@app.middleware("http")
async def safe_errors(request, call_next):
    try:
        response = await call_next(request)
    except Exception as error:
        reason = error_type(error)
        event(logging.ERROR, "api_operation_failed", error_code=reason)
        unavailable = isinstance(error, oracledb.Error)
        return JSONResponse(
            {"detail": "Oracle operation failed" if unavailable else "Service operation failed"},
            status_code=503 if unavailable else 500,
        )
    partner = getattr(request.state, "verified_partner", None)
    if partner is not None:
        response.headers["x-a1-partner"] = partner
    return response


@app.get("/health")
def health(request: Request):
    rows, elapsed = select(request.app.state.pool, "SELECT 1 AS ready FROM dual")
    return envelope(rows[0], elapsed)


@app.get("/health/api")
def api_health():
    """Check that the HTTP application can respond independently of Oracle."""
    return envelope({"ready": True})


@app.get("/api/v1/partner/upload/health", tags=["Partner ETL"], responses={503: {"description": "Приём недоступен"}})
def partner_upload_health(request: Request):
    """Check authenticated file intake without creating an upload or triggering ETL."""
    partner_for(request, "upload")
    try:
        with TemporaryFile(dir=ensure_spool_root()) as probe:
            probe.write(b"intake health")
            probe.flush()
            os.fsync(probe.fileno())
        rows, _ = select(request.app.state.pool, "SELECT 1 AS ready FROM dual")
        ready = bool(rows and rows[0]["ready"] == 1)
    except (OSError, ValueError, oracledb.Error):
        ready = False
    return envelope({"ready": ready}, status_code=200 if ready else 503)


@app.get("/api/v1/phones/best-installment")
def best_installment(request: Request):
    rows, elapsed = select(
        request.app.state.pool, sql("report", "best_installment"),
        country="C%", installment="Y", delivered_from=datetime(2024, 3, 16), minimum_colors=2,
    )
    return envelope(rows[0] if rows else None, elapsed)


@app.get("/api/v1/usage/files/daily")
def usage_daily(request: Request, report_date: date | None = None):
    selected = report_date or (datetime.now(MINSK).date() - timedelta(days=1))
    try:
        start = datetime.combine(selected, time.min)
        end = start + timedelta(days=1)
    except OverflowError:
        raise HTTPException(422, "Unsupported report date") from None
    rows, elapsed = select(
        request.app.state.pool, sql("report", "usage_daily"), day_start=start,
        day_end=end, voice=1, sms=2, data=3,
    )
    return envelope(rows, elapsed)


@app.get("/api/v1/tables/prefix-count")
def prefix_count(request: Request):
    with acquire(request.app.state.pool) as connection, connection.cursor() as cursor:
        ds, ref, message = cursor.var(int), cursor.var(int), cursor.var(str, size=400)
        started = perf_counter_ns()
        execute(cursor, sql("report", "count_prefixes"), ds_count=ds, ref_count=ref, message=message)
        ds_count, ref_count, text = ds.getvalue(), ref.getvalue(), message.getvalue()
        elapsed = elapsed_ms(started)
    return envelope(dict(ds=ds_count, ref=ref_count, total=ds_count + ref_count, message=text), elapsed)


def body_bounds(request, maximum):
    header = request.headers.get("content-length")
    if header is not None and not re.fullmatch(r"[0-9]{1,16}", header):
        raise HTTPException(400, "Invalid Content-Length")
    declared = int(header) if header is not None else None
    if declared is not None and declared > maximum:
        raise HTTPException(413, "Upload exceeds the size limit")
    return maximum, declared


def upload_filename(request):
    encoded = request.headers.get("x-filename-utf8")
    if encoded is None:
        return request.headers.get("x-filename", "upload")
    if not encoded.isascii() or re.search(r"%(?![0-9a-fA-F]{2})", encoded):
        raise HTTPException(400, "Invalid upload filename")
    try:
        return unquote(encoded, encoding="utf-8", errors="strict")
    except UnicodeError:
        raise HTTPException(400, "Invalid upload filename") from None


def training_result(stream):
    validated = validate_calls(stream)
    return validated.summary(), validated.quality()


@app.post("/api/v1/calls/summary")
async def csv_summary(request: Request):
    limits = request.app.state.limits
    maximum, declared = body_bounds(request, min(limits.summary_max_bytes, limits.upload_max_bytes))
    size = 0
    with SpooledTemporaryFile(max_size=limits.read_block_bytes) as stream:
        try:
            async for chunk in request.stream():
                size += len(chunk)
                if size > maximum:
                    raise HTTPException(413, "Upload exceeds the size limit")
                await run_in_threadpool(stream.write, chunk)
        except ClientDisconnect:
            raise HTTPException(400, "Upload interrupted") from None
        if declared is not None and size != declared:
            raise HTTPException(400, "Upload interrupted")
        stream.seek(0)
        async with request.app.state.summary_slots:
            summary, quality = await run_in_threadpool(training_result, stream)
    if quality["rejected"] or quality["file_error"]:
        event(logging.WARNING, "training_csv_rejected", **quality)
    return envelope({"subscriber_summary": summary, "quality": quality})


@app.post("/api/v1/partner/files", status_code=201, tags=["Partner ETL"],
          responses={429: {"description": "Upload capacity in use"}, 507: {"description": "Insufficient spool capacity"}})
async def upload_file(request: Request):
    partner = partner_for(request, "upload")
    limits = request.app.state.limits
    maximum, declared = body_bounds(request, limits.upload_max_bytes)
    slots = request.app.state.upload_slots
    large = declared is None or declared >= limits.upload_large_threshold_bytes
    large_slots = request.app.state.large_upload_slots if large else None
    if slots.locked() or (large_slots is not None and large_slots.locked()):
        raise HTTPException(429, "Too many active uploads", headers={"Retry-After": "5"})
    async with slots, (large_slots if large_slots is not None else nullcontext()):
        return await receive_partner_file(request, partner, limits, maximum, declared)


async def receive_partner_file(request, partner, limits, maximum, declared):
    capacity = maximum if declared is None else declared
    with Upload(partner, upload_filename(request)) as upload:
        reserved = False
        try:
            async for chunk in request.stream():
                if upload.size + len(chunk) > capacity:
                    raise HTTPException(413, "Upload exceeds the size limit")
                if not reserved:
                    await run_in_threadpool(upload.reserve, capacity, limits)
                    reserved = True
                await run_in_threadpool(upload.write, chunk)
        except SpoolCapacityExceeded:
            await run_in_threadpool(upload.discard)
            raise HTTPException(507, "Insufficient spool capacity") from None
        except ClientDisconnect:
            complete = False
        except HTTPException:
            await run_in_threadpool(upload.discard)
            raise
        else:
            complete = declared is None or declared == upload.size
        metadata = await run_in_threadpool(upload.finish, complete=complete)

    if not complete:
        event(logging.WARNING, "upload_interrupted", file_id=metadata["file_id"], status="partial")
    try:
        elapsed = await run_in_threadpool(register, request.app.state.pool, metadata)
    except oracledb.Error as error:
        event(logging.ERROR, "file_registration_deferred", file_id=metadata["file_id"],
              error_code=error_type(error))
        return envelope({"file_id": metadata["file_id"], "state": "queued"}, status_code=202)
    return envelope({"file_id": metadata["file_id"], "state": "pending", "upload_complete": complete},
                    elapsed, status_code=201 if complete else 202)
