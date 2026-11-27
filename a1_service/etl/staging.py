"""Stream one file into transaction-scoped Oracle staging tables."""

import hashlib
from contextlib import contextmanager
from dataclasses import astuple

import oracledb

from a1_service.calls import CsvStatus, Rejection, read_calls
from a1_service.partner.spool import ChecksumMismatch

STAGE_ROW = """
    INSERT INTO etl_test.partner_etl_stage_rows (
        line_number, call_id, subscriber_id, start_time, duration_sec, cost, status
    ) VALUES (:1, :2, :3, :4, :5, :6, :7)
"""
STAGE_REJECTION = """
    INSERT INTO etl_test.partner_etl_stage_rejected (line_number, call_id, reason)
    VALUES (:1, :2, :3)
"""


@contextmanager
def verified_csv(path, metadata, block_bytes):
    with path.open("rb", buffering=block_bytes) as stream:
        digest = hashlib.sha256()
        while block := stream.read(block_bytes):
            digest.update(block)
        if digest.hexdigest() != metadata["checksum"]:
            raise ChecksumMismatch
        stream.seek(0)
        yield stream


def stage_file(connection, path, metadata, limits):
    status = CsvStatus()
    with verified_csv(path, metadata, limits.read_block_bytes) as stream, \
            connection.cursor() as valid, connection.cursor() as invalid:
        valid.setinputsizes(None, 512, 512, oracledb.DB_TYPE_TIMESTAMP, None, None, 9)
        invalid.setinputsizes(None, 512, 48)
        accepted, rejected = [], []
        size = 0

        def flush():
            if accepted:
                valid.executemany(STAGE_ROW, accepted)
                accepted.clear()
            if rejected:
                invalid.executemany(STAGE_REJECTION, rejected)
                rejected.clear()

        for item in read_calls(stream, status, upload_complete=bool(metadata["upload_complete"]),
                               max_record_bytes=limits.csv_record_max_bytes):
            if isinstance(item, Rejection):
                batch, row = rejected, astuple(item)
            else:
                line, call = item
                batch, row = accepted, (line, *astuple(call))
            row_size = 128 + sum(len(part.encode("utf-8")) for part in row if isinstance(part, str))
            if len(accepted) + len(rejected) == limits.batch_max_rows or size + row_size > limits.batch_max_bytes:
                flush()
                size = 0
            batch.append(row)
            size += row_size
        flush()
    return status.file_error
